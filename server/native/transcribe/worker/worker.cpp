// Minimal long-lived Parakeet worker for the Vektor transcription prototype.
//
// Protocol (little-endian, stdin/stdout):
//   request : uint32 n_samples, then n_samples * float32 (mono, 16 kHz)
//   response: uint32 byte_length, then utf-8 text
// A zero-length request asks the worker to exit.
#include "parakeet.h"

#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

static bool read_exact(void * dst, size_t n) {
    size_t got = 0;
    while (got < n) {
        const size_t r = fread((char *) dst + got, 1, n - got, stdin);
        if (r == 0) return false;
        got += r;
    }
    return true;
}

static void write_exact(const void * src, size_t n) {
    fwrite(src, 1, n, stdout);
    fflush(stdout);
}

int main(int argc, char ** argv) {
    const char * model = argc > 1 ? argv[1] : "models/ggml-parakeet-tdt-0.6b-v3-q8_0.bin";
    const int n_threads = argc > 2 ? atoi(argv[2]) : 4;

    struct parakeet_context_params ctx_params = parakeet_context_default_params();
    ctx_params.use_gpu = false;

    struct parakeet_context * pctx =
        parakeet_init_from_file_with_params(model, ctx_params);
    if (pctx == nullptr) {
        fprintf(stderr, "worker: failed to load model '%s'\n", model);
        return 1;
    }

    // Signal readiness so the host can stop waiting.
    fprintf(stdout, "ready\n");
    fflush(stdout);

    for (;;) {
        uint32_t n_samples = 0;
        if (!read_exact(&n_samples, sizeof(n_samples))) break;
        if (n_samples == 0) break;

        std::vector<float> pcm(n_samples);
        if (!read_exact(pcm.data(), (size_t) n_samples * sizeof(float))) break;

        struct parakeet_full_params full =
            parakeet_full_default_params(PARAKEET_SAMPLING_GREEDY);
        full.n_threads = n_threads;

        std::string text;
        if (parakeet_full(pctx, full, pcm.data(), (int) pcm.size()) != 0) {
            text = "\x01"; // sentinel: failure
        } else {
            const int n_segments = parakeet_full_n_segments(pctx);
            for (int i = 0; i < n_segments; ++i) {
                const char * segment = parakeet_full_get_segment_text(pctx, i);
                if (!segment) continue;
                if (!text.empty()) text += " ";
                text += segment;
            }
        }

        while (!text.empty() && (text.back() == '\n' || text.back() == ' ')) {
            text.pop_back();
        }
        while (!text.empty() && text.front() == ' ') text.erase(text.begin());

        const uint32_t len = (uint32_t) text.size();
        write_exact(&len, sizeof(len));
        if (len) write_exact(text.data(), len);
    }

    parakeet_free(pctx);
    return 0;
}
