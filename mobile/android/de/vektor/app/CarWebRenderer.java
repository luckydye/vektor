package de.vektor.app;

import android.app.Presentation;
import android.content.Context;
import android.graphics.Color;
import android.graphics.Rect;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import androidx.annotation.NonNull;
import androidx.car.app.CarContext;
import androidx.car.app.SurfaceCallback;
import androidx.car.app.SurfaceContainer;

import org.json.JSONException;
import org.json.JSONObject;

/**
 * Renders Vektor's Android Auto UI with a Chromium {@link WebView} hosted on a
 * {@link VirtualDisplay} + {@link Presentation} backed by Android Auto's {@link SurfaceContainer}.
 *
 * Uses {@code loadDataWithBaseURL(host + "/", ...)} with the synced Vektor session cookie so all
 * relative URLs (images, files, avatars) authenticate automatically and startup is instant.
 */
final class CarWebRenderer implements SurfaceCallback {
    private static final String TAG = "vektor-auto-web";

    private final CarContext carContext;
    private final Handler main = new Handler(Looper.getMainLooper());

    private VirtualDisplay virtualDisplay;
    private Presentation presentation;
    private WebView webView;
    private boolean pageReady;
    private int surfaceWidth;
    private int surfaceHeight;
    private float density = 1f;
    private Rect safeArea;

    private String host;
    private String loadedHost;
    private String botTitle = "Vektor";
    private String phase = "idle";
    private String transcript = "";
    private String reply = "";
    private String toolStatus = "";
    private String errorMessage = "";

    CarWebRenderer(CarContext carContext) {
        this.carContext = carContext;
    }

    void setState(
            String host,
            String botTitle,
            String phase,
            String transcript,
            String reply,
            String toolStatus,
            String errorMessage) {
        this.host = host;
        this.botTitle = botTitle == null || botTitle.isEmpty() ? "Vektor" : botTitle;
        this.phase = phase == null ? "idle" : phase;
        this.transcript = transcript == null ? "" : transcript;
        this.reply = reply == null ? "" : reply;
        this.toolStatus = toolStatus == null ? "" : toolStatus;
        this.errorMessage = errorMessage == null ? "" : errorMessage;

        if (webView != null && host != null && !host.equals(loadedHost)) {
            loadPage();
            return;
        }
        pushState();
    }

    void setLevel(float level) {
        if (!pageReady || webView == null) return;
        float clamped = Math.max(0f, Math.min(1f, level));
        webView.evaluateJavascript("window.vektorCar&&window.vektorCar.setLevel(" + clamped + ")", null);
    }

    @Override
    public void onSurfaceAvailable(@NonNull SurfaceContainer container) {
        tearDown();
        if (container.getSurface() == null || container.getWidth() <= 0 || container.getHeight() <= 0) {
            return;
        }
        surfaceWidth = container.getWidth();
        surfaceHeight = container.getHeight();
        density = Math.max(1f, container.getDpi() / 160f);
        if (safeArea == null) {
            safeArea = new Rect(0, 0, surfaceWidth, surfaceHeight);
        }

        try {
            DisplayManager dm = (DisplayManager) carContext.getSystemService(Context.DISPLAY_SERVICE);
            virtualDisplay = dm.createVirtualDisplay(
                    "vektor-car-ui",
                    surfaceWidth,
                    surfaceHeight,
                    Math.max(120, container.getDpi()),
                    container.getSurface(),
                    DisplayManager.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY);

            presentation = new Presentation(carContext, virtualDisplay.getDisplay());
            Context displayContext = presentation.getContext();

            FrameLayout root = new FrameLayout(displayContext);
            root.setBackgroundColor(Color.BLACK);

            webView = new WebView(displayContext);
            webView.setBackgroundColor(Color.BLACK);
            webView.setVerticalScrollBarEnabled(false);
            webView.setHorizontalScrollBarEnabled(false);

            WebSettings settings = webView.getSettings();
            settings.setJavaScriptEnabled(true);
            settings.setDomStorageEnabled(true);
            settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
            settings.setLoadsImagesAutomatically(true);
            settings.setUseWideViewPort(false);

            webView.setWebViewClient(new WebViewClient() {
                @Override
                public void onPageFinished(WebView view, String url) {
                    pageReady = true;
                    pushInsets();
                    pushState();
                }
            });

            root.addView(webView, new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            presentation.setContentView(root);
            presentation.show();

            loadPage();
        } catch (Exception error) {
            Log.e(TAG, "Failed to create car WebView presentation", error);
            tearDown();
        }
    }

    @Override
    public void onVisibleAreaChanged(@NonNull Rect visibleArea) {
        if (visibleArea.width() > 0 && visibleArea.height() > 0) {
            safeArea = new Rect(visibleArea);
            pushInsets();
        }
    }

    @Override
    public void onStableAreaChanged(@NonNull Rect stableArea) {
        if (stableArea.width() > 0 && stableArea.height() > 0) {
            safeArea = new Rect(stableArea);
            pushInsets();
        }
    }

    @Override
    public void onScroll(float distanceX, float distanceY) {
        if (!pageReady || webView == null) return;
        float dx = distanceX / density;
        float dy = distanceY / density;
        webView.evaluateJavascript("window.vektorCar&&window.vektorCar.scroll(" + dx + "," + dy + ")", null);
    }

    @Override
    public void onSurfaceDestroyed(@NonNull SurfaceContainer container) {
        tearDown();
    }

    void destroy() {
        main.post(this::tearDown);
    }

    private void loadPage() {
        if (webView == null) return;
        pageReady = false;
        loadedHost = host;
        String baseUrl = (host != null && !host.isEmpty()) ? host + "/" : "https://vektor.local/";
        syncCookies(host);
        webView.loadDataWithBaseURL(baseUrl, CAR_HTML, "text/html", "utf-8", null);
    }

    private void syncCookies(String origin) {
        if (origin == null || origin.isEmpty()) return;
        String cookieHeader = AssistantStore.readCookie(carContext, origin);
        if (cookieHeader == null || cookieHeader.isEmpty()) return;
        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        for (String pair : cookieHeader.split(";")) {
            String trimmed = pair.trim();
            if (!trimmed.isEmpty()) {
                cm.setCookie(origin, trimmed + "; Path=/");
            }
        }
        cm.flush();
    }

    private void pushInsets() {
        if (!pageReady || webView == null || safeArea == null || surfaceWidth <= 0 || surfaceHeight <= 0) {
            return;
        }
        int left = Math.round(safeArea.left / density);
        int top = Math.round(safeArea.top / density);
        int right = Math.round(Math.max(0, surfaceWidth - safeArea.right) / density);
        int bottom = Math.round(Math.max(0, surfaceHeight - safeArea.bottom) / density);
        webView.evaluateJavascript(
                "window.vektorCar&&window.vektorCar.setInsets(" + left + "," + top + "," + right + "," + bottom + ")",
                null);
    }

    private void pushState() {
        if (!pageReady || webView == null) return;
        try {
            JSONObject payload = new JSONObject()
                    .put("bot", botTitle)
                    .put("phase", phase)
                    .put("transcript", transcript)
                    .put("reply", reply)
                    .put("tool", toolStatus)
                    .put("error", errorMessage);
            webView.evaluateJavascript(
                    "window.vektorCar&&window.vektorCar.setState(" + JSONObject.quote(payload.toString()) + ")",
                    null);
        } catch (JSONException ignored) {}
    }

    private void tearDown() {
        pageReady = false;
        if (webView != null) {
            try {
                webView.stopLoading();
                webView.destroy();
            } catch (Exception ignored) {}
            webView = null;
        }
        if (presentation != null) {
            try {
                presentation.dismiss();
            } catch (Exception ignored) {}
            presentation = null;
        }
        if (virtualDisplay != null) {
            try {
                virtualDisplay.release();
            } catch (Exception ignored) {}
            virtualDisplay = null;
        }
    }

    private static final String CAR_HTML = "<!doctype html><html lang='en'><head>"
            + "<meta charset='utf-8'>"
            + "<meta name='viewport' content='width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no'>"
            + "<style>"
            + ":root{--bg:#000;--fg:#f4f4f5;--muted:#a1a1aa;--dim:#71717a;--card:#141418;--border:#27272a;"
            + "--accent:#71717a;--level:0;--in-l:0px;--in-t:0px;--in-r:0px;--in-b:0px;}"
            + "*{box-sizing:border-box;margin:0;padding:0;}"
            + "html,body{width:100%;height:100%;background:var(--bg);color:var(--fg);"
            + "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;"
            + "overflow:hidden;-webkit-font-smoothing:antialiased;}"
            + ".app{position:fixed;inset:0;display:flex;flex-direction:column;"
            + "padding:calc(var(--in-t) + 20px) calc(var(--in-r) + 28px) calc(var(--in-b) + 22px) calc(var(--in-l) + 28px);}"
            + ".header{display:flex;align-items:center;gap:14px;padding-right:136px;min-height:36px;flex-shrink:0;}"
            + ".bot{font-size:24px;font-weight:700;letter-spacing:-0.02em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}"
            + ".status{display:inline-flex;align-items:center;gap:8px;font-size:16px;font-weight:500;color:var(--accent);flex-shrink:0;}"
            + ".dot{width:9px;height:9px;border-radius:999px;background:var(--accent);}"
            + ".tool{font-size:14px;color:var(--muted);background:#18181b;border:1px solid var(--border);"
            + "padding:3px 10px;border-radius:999px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:220px;}"
            + ".content{flex:1;min-height:0;overflow-y:auto;margin-top:18px;display:flex;flex-direction:column;gap:14px;}"
            + ".hint{font-size:21px;color:var(--dim);margin-top:6px;}"
            + ".user{font-size:19px;line-height:1.35;color:var(--muted);}"
            + ".reply{font-size:22px;line-height:1.4;color:var(--fg);}"
            + ".reply h1,.reply h2,.reply h3{font-weight:700;margin:10px 0 6px;line-height:1.25;}"
            + ".reply h1{font-size:26px;}.reply h2{font-size:23px;}.reply h3{font-size:20px;}"
            + ".reply p{margin:0 0 10px;}.reply p:last-child{margin-bottom:0;}"
            + ".reply ul,.reply ol{margin:4px 0 10px 24px;}.reply li{margin-bottom:4px;}"
            + ".reply blockquote{border-left:3px solid var(--border);padding-left:12px;color:var(--muted);margin:8px 0;}"
            + ".reply code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:0.86em;"
            + "background:#18181b;border:1px solid var(--border);padding:1px 6px;border-radius:6px;}"
            + ".reply pre{background:#111114;border:1px solid var(--border);border-radius:12px;"
            + "padding:12px 14px;overflow-x:auto;margin:8px 0;}"
            + ".reply pre code{background:none;border:none;padding:0;font-size:16px;line-height:1.4;}"
            + ".reply img{display:block;max-width:100%;max-height:220px;object-fit:contain;"
            + "border-radius:14px;border:1px solid var(--border);margin:8px 0;background:#0a0a0c;}"
            + ".reply .gallery{display:flex;gap:12px;overflow-x:auto;scroll-snap-type:x mandatory;margin:8px 0;padding-bottom:2px;}"
            + ".reply .gallery::-webkit-scrollbar{display:none;}"
            + ".reply .gallery img{flex:0 0 auto;height:185px;max-width:85%;margin:0;scroll-snap-align:start;}"
            + ".ui{display:flex;flex-direction:column;gap:10px;margin:8px 0;}"
            + ".ui-card{border:1px solid var(--border);border-radius:14px;background:#111114;overflow:hidden;}"
            + ".ui-card-h{padding:10px 14px;border-bottom:1px solid var(--border);}"
            + ".ui-card-t{font-size:19px;font-weight:700;}.ui-card-s{font-size:15px;color:var(--muted);margin-top:2px;}"
            + ".ui-card-b{padding:12px 14px;display:flex;flex-direction:column;gap:10px;}"
            + ".ui-stack{display:flex;flex-direction:column;}.ui-row{display:flex;flex-wrap:wrap;align-items:center;}"
            + ".ui-grid{display:grid;}.ui-div{border:0;border-top:1px solid var(--border);margin:4px 0;}"
            + ".ui-stat{border:1px solid var(--border);border-radius:12px;background:#141418;padding:10px 12px;min-width:0;}"
            + ".ui-stat-l{font-size:13px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em;}"
            + ".ui-stat-v{font-size:26px;font-weight:700;line-height:1.15;margin-top:2px;}"
            + ".ui-stat-n{font-size:15px;color:var(--muted);margin-top:2px;}"
            + ".ui-txt{font-size:19px;line-height:1.4;}.ui-txt.m{color:var(--muted);}.ui-txt.b{font-weight:600;}"
            + ".ui-txt.sm{font-size:16px;}.ui-txt.lg{font-size:23px;}"
            + ".ui-badge{display:inline-flex;align-items:center;padding:3px 10px;border-radius:999px;font-size:14px;font-weight:600;"
            + "border:1px solid var(--border);background:#18181b;color:var(--muted);}"
            + ".ui-badge.info{background:rgba(59,130,246,.16);border-color:rgba(59,130,246,.4);color:#60a5fa;}"
            + ".ui-badge.success{background:rgba(16,185,129,.16);border-color:rgba(16,185,129,.4);color:#34d399;}"
            + ".ui-badge.warning{background:rgba(245,158,11,.16);border-color:rgba(245,158,11,.4);color:#fbbf24;}"
            + ".ui-badge.error{background:rgba(239,68,68,.16);border-color:rgba(239,68,68,.4);color:#f87171;}"
            + ".ui-prog-h{display:flex;justify-content:space-between;font-size:15px;color:var(--muted);margin-bottom:4px;}"
            + ".ui-prog-t{height:8px;border-radius:999px;background:#18181b;border:1px solid var(--border);overflow:hidden;}"
            + ".ui-prog-b{height:100%;border-radius:999px;background:#3b82f6;}"
            + ".ui-prog-b.success{background:#10b981;}.ui-prog-b.warning{background:#f59e0b;}.ui-prog-b.error{background:#ef4444;}"
            + ".ui-spark{display:block;width:100%;height:48px;color:#3b82f6;}"
            + ".ui-spark.success{color:#10b981;}.ui-spark.warning{color:#f59e0b;}.ui-spark.error{color:#ef4444;}"
            + ".ui-list{border:1px solid var(--border);border-radius:12px;background:#141418;overflow:hidden;}"
            + ".ui-item{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 14px;border-bottom:1px solid var(--border);}"
            + ".ui-item:last-child{border-bottom:0;}"
            + ".ui-item-t{font-size:18px;font-weight:500;}.ui-item-s{font-size:15px;color:var(--muted);}"
            + ".ui-item-r{font-size:17px;font-weight:600;color:var(--muted);white-space:nowrap;}"
            + ".reply table{width:100%;border-collapse:collapse;margin:8px 0;font-size:17px;}"
            + ".reply th,.reply td{border:1px solid var(--border);padding:6px 10px;text-align:left;}"
            + ".reply th{background:#141418;font-weight:600;}"
            + ".reply .chip{display:inline-block;background:#18181b;border:1px solid var(--border);"
            + "color:#e4e4e7;padding:1px 8px;border-radius:8px;font-size:0.9em;}"
            + ".reply a{color:#93c5fd;text-decoration:none;}"
            + ".error{background:#1f1215;border:1px solid #7f1d1d;color:#fca5a5;border-radius:14px;padding:14px 16px;font-size:19px;line-height:1.35;}"
            + ".dots{display:inline-flex;gap:8px;padding:8px 2px;}"
            + ".dots span{width:9px;height:9px;border-radius:999px;background:var(--accent);animation:b 1.1s infinite ease-in-out;}"
            + ".dots span:nth-child(2){animation-delay:.18s;}.dots span:nth-child(3){animation-delay:.36s;}"
            + "@keyframes b{0%,80%,100%{opacity:.35;transform:translateY(0)}40%{opacity:1;transform:translateY(-4px)}}"
            + ".glow{position:fixed;left:0;right:0;bottom:0;height:28px;pointer-events:none;opacity:0;transition:opacity .25s ease;}"
            + ".glow.on{opacity:1;}"
            + ".glow::before{content:'';position:absolute;inset:0;background:linear-gradient(to top,var(--accent),transparent);opacity:calc(0.20 + var(--level) * 0.25);}"
            + ".glow::after{content:'';position:absolute;left:18%;right:18%;bottom:0;height:calc(3px + var(--level) * 3px);"
            + "background:linear-gradient(90deg,transparent,var(--accent),transparent);}"
            + "body[data-phase='listening']{--accent:#60a5fa;}"
            + "body[data-phase='transcribing'],body[data-phase='thinking']{--accent:#fbbf24;}"
            + "body[data-phase='speaking']{--accent:#34d399;}"
            + "body[data-phase='error']{--accent:#f87171;}"
            + "</style></head><body data-phase='idle'>"
            + "<div class='app'>"
            + "  <div class='header'>"
            + "    <div class='bot' id='bot'>Vektor</div>"
            + "    <div class='status'><span class='dot'></span><span id='statusText'>Ready</span></div>"
            + "    <div class='tool' id='tool' style='display:none'></div>"
            + "  </div>"
            + "  <div class='content' id='content'></div>"
            + "</div>"
            + "<div class='glow' id='glow'></div>"
            + "<script>"
            + "(function(){"
            + "const $=id=>document.getElementById(id);"
            + "const esc=s=>s.replace(/[&<>\"']/g,m=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[m]));"
            + "function inline(s){"
            + "  let out=esc(s);"
            + "  out=out.replace(/!\\[([^\\]]*)\\]\\(([^)\\s]+)\\)/g,(_,a,u)=>`<img src=\"${u}\" alt=\"${a}\">`);"
            + "  out=out.replace(/\\[([^\\]]+)\\]\\((doc:[^)]+|mention:[^)]+)\\)/g,(_,l)=>`<span class=\"chip\">${l}</span>`);"
            + "  out=out.replace(/\\[([^\\]]+)\\]\\((https?:\\/\\/[^)\\s]+|\\/?[^)\\s]+)\\)/g,(_,l,u)=>`<a href=\"${u}\">${l}</a>`);"
            + "  out=out.replace(/`([^`]+)`/g,'<code>$1</code>');"
            + "  out=out.replace(/\\*\\*([^*]+)\\*\\*/g,'<strong>$1</strong>');"
            + "  out=out.replace(/~~([^~]+)~~/g,'<del>$1</del>');"
            + "  out=out.replace(/(^|[^*])\\*([^*]+)\\*/g,'$1<em>$2</em>');"
            + "  return out;"
            + "}"
            + "const UI_TAGS=new Set(['Card','Row','Stack','Grid','Divider','Stat','Text','Badge','Progress','Sparkline','Image','Gallery','List','Item']);"
            + "const safeUrl=u=>typeof u==='string'&&((u.startsWith('/')&&!u.startsWith('//'))||/^https?:\\/\\//i.test(u.trim()));"
            + "function parseUi(src){"
            + "  let pos=0,len=src.length;"
            + "  const ws=()=>{while(pos<len&&/\\s/.test(src[pos]))pos++;};"
            + "  const id=()=>{let s=pos;while(pos<len&&/[A-Za-z0-9_-]/.test(src[pos]))pos++;return src.slice(s,pos);};"
            + "  const str=q=>{pos++;let o='';while(pos<len&&src[pos]!==q){if(src[pos]==='\\\\'&&pos+1<len){const n=src[pos+1];o+=n==='n'?'\\n':n==='t'?'\\t':n;pos+=2;}else o+=src[pos++];}if(src[pos]===q)pos++;return o;};"
            + "  const lit=()=>{ws();if(pos>=len)return null;const c=src[pos];if(c==='\"'||c===\"'\")return str(c);"
            + "    if(c==='['){pos++;let a=[];ws();while(pos<len&&src[pos]!==']'){a.push(lit());ws();if(src[pos]===','){pos++;ws();}else break;}if(src[pos]===']')pos++;return a;}"
            + "    if(c==='{'){pos++;let o={};ws();while(pos<len&&src[pos]!=='}'){const k=(src[pos]==='\"'||src[pos]===\"'\")?str(src[pos]):id();ws();if(!k)break;if(src[pos]===':'){pos++;o[k]=lit();}else o[k]=true;ws();if(src[pos]===','){pos++;ws();}else break;}if(src[pos]==='}')pos++;return o;}"
            + "    if(src.startsWith('true',pos)){pos+=4;return true;}if(src.startsWith('false',pos)){pos+=5;return false;}if(src.startsWith('null',pos)){pos+=4;return null;}"
            + "    const m=src.slice(pos).match(/^-?\\d+(?:\\.\\d+)?/);if(m){pos+=m[0].length;return Number(m[0]);}"
            + "    let s=pos;while(pos<len&&!/[\\s,}\\]]/.test(src[pos]))pos++;return src.slice(s,pos);};"
            + "  const braced=()=>{pos++;const v=lit();let d=1;while(pos<len&&d>0){const c=src[pos];if(c==='\"'||c===\"'\")str(c);else if(c==='{'){d++;pos++;}else if(c==='}'){d--;pos++;}else pos++;}return v;};"
            + "  const props=()=>{let p={};while(pos<len){ws();if(pos>=len||src[pos]==='>'||src.startsWith('/>',pos))break;const k=id();if(!k){pos++;continue;}ws();"
            + "    if(src[pos]==='='){pos++;ws();const c=src[pos];p[k]=c==='\"'||c===\"'\"?str(c):c==='{'?braced():id();}else p[k]=true;}return p;};"
            + "  const kids=close=>{let ns=[];while(pos<len){if(src[pos]==='<'){if(src.startsWith('</',pos)){const sv=pos;pos+=2;ws();const cn=id();while(pos<len&&src[pos]!=='>')pos++;if(src[pos]==='>')pos++;if(close&&cn===close)return ns;if(!close)continue;pos=sv;return ns;}"
            + "    const sv=pos;pos++;const t=id();if(!t||!/^[A-Z]/.test(t)){pos=sv+1;continue;}const p=props();ws();let sc=false;if(src.startsWith('/>',pos)){sc=true;pos+=2;}else if(src[pos]==='>')pos++;else sc=true;"
            + "    const ch=sc?[]:kids(t);if(UI_TAGS.has(t))ns.push({t,p,ch});else ns.push(...ch);}else{const nt=src.indexOf('<',pos);const raw=nt===-1?src.slice(pos):src.slice(pos,nt);pos=nt===-1?len:nt;if(raw.trim())ns.push({txt:raw.replace(/\\s+/g,' ').trim()});}}return ns;};"
            + "  return kids(null);"
            + "}"
            + "function renderUiNodes(ns){return ns.map(renderUiNode).join('');}"
            + "function renderUiNode(n){"
            + "  if(n.txt!==undefined)return esc(n.txt);"
            + "  const p=n.p||{},ch=()=>renderUiNodes(n.ch||[]),s=(k,d='')=>p[k]==null?d:String(p[k]);"
            + "  switch(n.t){"
            + "    case 'Card':{const h=(p.title||p.subtitle)?`<div class='ui-card-h'>${p.title?`<div class='ui-card-t'>${esc(s('title'))}</div>`:''}${p.subtitle?`<div class='ui-card-s'>${esc(s('subtitle'))}</div>`:''}</div>`:'';"
            + "      return `<div class='ui-card'>${h}${n.ch.length?`<div class='ui-card-b'>${ch()}</div>`:''}</div>`;}"
            + "    case 'Stack':return `<div class='ui-stack' style='gap:${Math.max(2,Math.min(28,Number(p.gap)||10))}px'>${ch()}</div>`;"
            + "    case 'Row':return `<div class='ui-row' style='gap:${Math.max(2,Math.min(28,Number(p.gap)||10))}px'>${ch()}</div>`;"
            + "    case 'Grid':{const cols=Math.max(1,Math.min(4,Math.round(Number(p.cols)||2)));return `<div class='ui-grid' style='grid-template-columns:repeat(${cols},minmax(0,1fr));gap:${Math.max(2,Math.min(24,Number(p.gap)||10))}px'>${ch()}</div>`;}"
            + "    case 'Divider':return `<hr class='ui-div'>`;"
            + "    case 'Stat':return `<div class='ui-stat'>${p.label?`<div class='ui-stat-l'>${esc(s('label'))}</div>`:''}<div class='ui-stat-v'>${esc(s('value'))}</div>${p.note?`<div class='ui-stat-n'>${esc(s('note'))}</div>`:''}</div>`;"
            + "    case 'Text':return `<div class='ui-txt${p.muted?' m':''}${p.bold?' b':''}${p.size==='sm'?' sm':p.size==='lg'?' lg':''}'>${ch()}</div>`;"
            + "    case 'Badge':return `<span class='ui-badge ${esc(s('tone'))}'>${p.label?esc(s('label')):ch()}</span>`;"
            + "    case 'Progress':{const mx=Math.max(1,Number(p.max)||100),vl=Math.max(0,Math.min(mx,Number(p.value)||0)),pct=Math.round(vl/mx*100);"
            + "      return `<div>${p.label?`<div class='ui-prog-h'><span>${esc(s('label'))}</span><span>${pct}%</span></div>`:''}<div class='ui-prog-t'><div class='ui-prog-b ${esc(s('tone'))}' style='width:${pct}%'></div></div></div>`;}"
            + "    case 'Sparkline':{const arr=Array.isArray(p.data)?p.data.map(Number).filter(Number.isFinite):[];if(arr.length<2)return '';"
            + "      const mn=Math.min(...arr),mx=Math.max(...arr),rg=mx-mn||1,w=480,h=72,px=6,pt=10,pb=8;"
            + "      const pts=arr.map((v,i)=>[px+i/(arr.length-1)*(w-px*2),h-pb-(v-mn)/rg*(h-pt-pb)]);"
            + "      let ln=`M ${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;"
            + "      for(let i=0;i<pts.length-1;i++){const a=pts[Math.max(0,i-1)],b=pts[i],c=pts[i+1],d=pts[Math.min(pts.length-1,i+2)];"
            + "        ln+=` C ${(b[0]+(c[0]-a[0])/6).toFixed(1)},${(b[1]+(c[1]-a[1])/6).toFixed(1)} ${(c[0]-(d[0]-b[0])/6).toFixed(1)},${(c[1]-(d[1]-b[1])/6).toFixed(1)} ${c[0].toFixed(1)},${c[1].toFixed(1)}`;}"
            + "      const ar=ln+` L ${pts[pts.length-1][0].toFixed(1)},${h} L ${px},${h} Z`;"
            + "      return `<svg viewBox='0 0 ${w} ${h}' preserveAspectRatio='none' class='ui-spark ${esc(s('tone'))}'><path d='${ar}' fill='currentColor' opacity='0.14'/><path d='${ln}' fill='none' stroke='currentColor' stroke-width='2.2' vector-effect='non-scaling-stroke' stroke-linecap='round' stroke-linejoin='round'/></svg>`;}"
            + "    case 'Image':return safeUrl(p.src)?`<img src=\"${esc(s('src'))}\" alt=\"${esc(s('alt'))}\">`:'';"
            + "    case 'Gallery':{const imgs=(n.ch||[]).filter(c=>c.t==='Image'&&c.p&&safeUrl(c.p.src)).map(c=>`<img src=\"${esc(String(c.p.src))}\" alt=\"${esc(String(c.p.alt||''))}\">`);return imgs.length?`<div class='gallery'>${imgs.join('')}</div>`:'';}"
            + "    case 'List':return `<div class='ui-list'>${ch()}</div>`;"
            + "    case 'Item':return `<div class='ui-item'><div>${p.title?`<div class='ui-item-t'>${esc(s('title'))}</div>`:''}${p.subtitle?`<div class='ui-item-s'>${esc(s('subtitle'))}</div>`:''}${ch()}</div>${p.trailing?`<div class='ui-item-r'>${esc(s('trailing'))}</div>`:''}</div>`;"
            + "    default:return '';"
            + "  }"
            + "}"
            + "function md(src){"
            + "  const lines=src.replace(/\\r\\n?/g,'\\n').split('\\n');"
            + "  let html='',i=0;"
            + "  while(i<lines.length){"
            + "    const l=lines[i];"
            + "    if(/^```+\\s*ui\\s*$/i.test(l.trim())){"
            + "      i++;let ui=[];while(i<lines.length&&!/^```+\\s*$/.test(lines[i].trim())){ui.push(lines[i++]);}i++;"
            + "      const rendered=renderUiNodes(parseUi(ui.join('\\n')));if(rendered)html+=`<div class='ui'>${rendered}</div>`;continue;"
            + "    }"
            + "    if(l.trim().startsWith('```')){"
            + "      i++;let code=[];while(i<lines.length&&!lines[i].trim().startsWith('```')){code.push(lines[i++]);}i++;"
            + "      html+=`<pre><code>${esc(code.join('\\n'))}</code></pre>`;continue;"
            + "    }"
            + "    if(!l.trim()){i++;continue;}"
            + "    const h=l.match(/^(#{1,3})\\s+(.*)$/);if(h){html+=`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`;i++;continue;}"
            + "    if(l.includes('|')&&i+1<lines.length&&/^\\s*\\|?[\\s:-]+\\|[\\s|:-]+$/.test(lines[i+1])){"
            + "      const split=r=>r.trim().replace(/^\\||\\|$/g,'').split('|').map(c=>c.trim());"
            + "      const head=split(l);i+=2;let rows=[];"
            + "      while(i<lines.length&&lines[i].includes('|')&&lines[i].trim()){rows.push(split(lines[i++]));}"
            + "      html+='<table><thead><tr>'+head.map(c=>`<th>${inline(c)}</th>`).join('')+'</tr></thead><tbody>'"
            + "        +rows.map(r=>'<tr>'+r.map(c=>`<td>${inline(c)}</td>`).join('')+'</tr>').join('')+'</tbody></table>';continue;"
            + "    }"
            + "    if(/^\\s*[-*+]\\s+/.test(l)){"
            + "      let items=[];while(i<lines.length&&/^\\s*[-*+]\\s+/.test(lines[i])){items.push(lines[i++].replace(/^\\s*[-*+]\\s+/,''));}"
            + "      html+='<ul>'+items.map(it=>`<li>${inline(it)}</li>`).join('')+'</ul>';continue;"
            + "    }"
            + "    if(/^\\s*\\d+\\.\\s+/.test(l)){"
            + "      let items=[];while(i<lines.length&&/^\\s*\\d+\\.\\s+/.test(lines[i])){items.push(lines[i++].replace(/^\\s*\\d+\\.\\s+/,''));}"
            + "      html+='<ol>'+items.map(it=>`<li>${inline(it)}</li>`).join('')+'</ol>';continue;"
            + "    }"
            + "    if(/^\\s*>\\s?/.test(l)){"
            + "      let q=[];while(i<lines.length&&/^\\s*>\\s?/.test(lines[i])){q.push(lines[i++].replace(/^\\s*>\\s?/,''));}"
            + "      html+=`<blockquote>${inline(q.join('<br>'))}</blockquote>`;continue;"
            + "    }"
            + "    if(/^\\s*!\\[[^\\]]*\\]\\([^)\\s]+\\)\\s*$/.test(l)){"
            + "      let imgs=[];while(i<lines.length&&(!lines[i].trim()||/^\\s*!\\[[^\\]]*\\]\\([^)\\s]+\\)\\s*$/.test(lines[i]))){"
            + "        if(lines[i].trim())imgs.push(inline(lines[i].trim()));i++;}"
            + "      html+=imgs.length>1?`<div class='gallery'>${imgs.join('')}</div>`:imgs[0];continue;"
            + "    }"
            + "    let p=[];while(i<lines.length&&lines[i].trim()&&!/^(#{1,3}\\s|```|\\s*[-*+]\\s|\\s*\\d+\\.\\s|\\s*>|\\s*!\\[)/.test(lines[i])){p.push(lines[i++]);}"
            + "    html+=`<p>${p.map(inline).join('<br>')}</p>`;"
            + "  }"
            + "  return html;"
            + "}"
            + "const LABELS={idle:'Ready',listening:'Listening',transcribing:'Transcribing',thinking:'Thinking',speaking:'Speaking',error:'Error'};"
            + "window.vektorCar={"
            + "  setInsets(l,t,r,b){"
            + "    const s=document.documentElement.style;"
            + "    s.setProperty('--in-l',l+'px');s.setProperty('--in-t',t+'px');"
            + "    s.setProperty('--in-r',r+'px');s.setProperty('--in-b',b+'px');"
            + "  },"
            + "  setLevel(v){document.documentElement.style.setProperty('--level',String(v));},"
            + "  scroll(dx,dy){"
            + "    const g=document.querySelector('.gallery');"
            + "    if(g&&Math.abs(dx)>Math.abs(dy)){g.scrollLeft+=dx;return;}"
            + "    $('content').scrollTop+=dy;"
            + "  },"
            + "  setState(json){"
            + "    const st=JSON.parse(json);"
            + "    document.body.dataset.phase=st.phase||'idle';"
            + "    $('bot').textContent=st.bot||'Vektor';"
            + "    $('statusText').textContent=LABELS[st.phase]||'Ready';"
            + "    const tool=$('tool');"
            + "    if(st.tool&&(st.phase==='thinking'||st.phase==='speaking')){tool.textContent=st.tool;tool.style.display='';}else{tool.style.display='none';}"
            + "    $('glow').classList.toggle('on',st.phase&&st.phase!=='idle');"
            + "    const c=$('content');"
            + "    if(st.phase==='error'){"
            + "      c.innerHTML=`<div class='error'>${esc(st.error||'Something went wrong.')}</div>`;return;"
            + "    }"
            + "    const has=!!((st.transcript&&st.transcript.trim())||(st.reply&&st.reply.trim()));"
            + "    if(!has){"
            + "      c.innerHTML=st.phase==='idle'?`<div class='hint'>Tap Talk to ask ${esc(st.bot||'Vektor')} anything.</div>`:'';return;"
            + "    }"
            + "    let html='';"
            + "    if(st.transcript&&st.transcript.trim()){html+=`<div class='user'>${esc(st.transcript.trim())}</div>`;}"
            + "    if(st.reply&&st.reply.trim()){html+=`<div class='reply'>${md(st.reply)}</div>`;}"
            + "    else if(st.phase==='thinking'||st.phase==='transcribing'){html+=`<div class='dots'><span></span><span></span><span></span></div>`;}"
            + "    c.innerHTML=html;"
            + "    c.scrollTop=c.scrollHeight;"
            + "  }"
            + "};"
            + "})();"
            + "</script></body></html>";
}
