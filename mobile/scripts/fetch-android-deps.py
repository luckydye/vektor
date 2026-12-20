#!/usr/bin/env python3
"""
Fetches AndroidX Car App (and its transitive compile/runtime Maven dependencies) into
mobile/target/android-deps/ so bundle-android.sh can build the APK without Gradle.

Outputs under the cache dir:
  jars/*.jar         All library JARs (plain JARs + classes.jar extracted from AARs)
  res/<name>/        Non-empty resource directories extracted from AARs
  manifests/<name>.xml  Each AAR's AndroidManifest.xml (for inspection / package names)
  extra-packages.txt Colon-separated list of library R-class packages with resources
  ready              Marker file for the pinned root coordinates
"""
import hashlib
import os
import re
import shutil
import sys
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
import zipfile

ROOTS = [
    ("androidx.car.app", "app", "1.8.0"),
    ("androidx.car.app", "app-projected", "1.8.0"),
]

REPOS = [
    "https://dl.google.com/dl/android/maven2",
    "https://repo1.maven.org/maven2",
]

CACHE_DIR = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "target",
    "android-deps",
)

ROOT_SIG = hashlib.sha256(repr(ROOTS).encode()).hexdigest()


def version_key(v: str):
    """Rough Gradle-like version comparator (numeric segments, stable > pre-release)."""
    v = v.strip("[]()")
    if "," in v:
        v = v.split(",")[0].strip()
    parts = re.split(r"([.-])", v)
    key = []
    for p in parts:
        if p in (".", "-"):
            continue
        if p.isdigit():
            key.append((1, int(p), ""))
        else:
            # Pre-release tags sort below numeric segments.
            key.append((0, 0, p))
    return tuple(key)


def clean_version(v: str) -> str:
    v = v.strip()
    # Exact range like [1.8.0] -> 1.8.0
    if v.startswith("[") and v.endswith("]") and "," not in v:
        return v[1:-1].strip()
    if (v.startswith("[") or v.startswith("(")) and "," in v:
        return v[1:-1].split(",")[0].strip()
    return v


def artifact_url(repo: str, group: str, artifact: str, version: str, ext: str) -> str:
    gpath = group.replace(".", "/")
    return f"{repo}/{gpath}/{artifact}/{version}/{artifact}-{version}.{ext}"


def download(group: str, artifact: str, version: str, ext: str, dest: str) -> bool:
    if os.path.exists(dest):
        return True
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    tmp = dest + ".tmp"
    for repo in REPOS:
        url = artifact_url(repo, group, artifact, version, ext)
        try:
            with urllib.request.urlopen(url, timeout=30) as resp, open(tmp, "wb") as out:
                shutil.copyfileobj(resp, out)
            os.replace(tmp, dest)
            return True
        except urllib.error.HTTPError as e:
            if e.code != 404:
                raise
        except Exception:
            if os.path.exists(tmp):
                os.remove(tmp)
            raise
    if os.path.exists(tmp):
        os.remove(tmp)
    return False


def strip_ns(tag: str) -> str:
    return tag.split("}", 1)[-1] if "}" in tag else tag


def find_text(elem, name: str, default: str = "") -> str:
    for child in elem:
        if strip_ns(child.tag) == name and child.text:
            return child.text.strip()
    return default


def parse_pom(pom_path: str, m2_dir: str):
    tree = ET.parse(pom_path)
    root = tree.getroot()
    props = {}
    packaging = find_text(root, "packaging", "jar")
    version = find_text(root, "version", "")
    group = find_text(root, "groupId", "")

    # Load parent properties if any
    for child in root:
        if strip_ns(child.tag) == "parent":
            pg = find_text(child, "groupId")
            pa = find_text(child, "artifactId")
            pv = find_text(child, "version")
            if not group:
                group = pg
            if not version:
                version = pv
            if pg and pa and pv:
                ppom = os.path.join(m2_dir, pg, pa, pv, f"{pa}-{pv}.pom")
                if download(pg, pa, pv, "pom", ppom):
                    _, pprops, _, pmgmt = parse_pom(ppom, m2_dir)
                    props.update(pprops)
                else:
                    pmgmt = {}
            else:
                pmgmt = {}
            break
    else:
        pmgmt = {}

    props["project.version"] = version
    props["project.groupId"] = group

    for child in root:
        if strip_ns(child.tag) == "properties":
            for p in child:
                if p.text:
                    props[strip_ns(p.tag)] = p.text.strip()

    def resolve_prop(val: str) -> str:
        def repl(m):
            return props.get(m.group(1), m.group(0))
        return re.sub(r"\$\{([^}]+)\}", repl, val)

    mgmt = dict(pmgmt)
    for child in root:
        if strip_ns(child.tag) == "dependencyManagement":
            for deps_el in child:
                if strip_ns(deps_el.tag) == "dependencies":
                    for d in deps_el:
                        if strip_ns(d.tag) != "dependency":
                            continue
                        dg = resolve_prop(find_text(d, "groupId"))
                        da = resolve_prop(find_text(d, "artifactId"))
                        dv = resolve_prop(find_text(d, "version"))
                        ds = resolve_prop(find_text(d, "scope"))
                        dt = resolve_prop(find_text(d, "type"))
                        if ds == "import" and dt == "pom" and dg and da and dv:
                            bpom = os.path.join(m2_dir, dg, da, dv, f"{da}-{dv}.pom")
                            if download(dg, da, dv, "pom", bpom):
                                _, _, _, bmgmt = parse_pom(bpom, m2_dir)
                                mgmt.update(bmgmt)
                        elif dg and da and dv:
                            mgmt[(dg, da)] = clean_version(dv)

    deps = []
    for child in root:
        if strip_ns(child.tag) == "dependencies":
            for d in child:
                if strip_ns(d.tag) != "dependency":
                    continue
                scope = resolve_prop(find_text(d, "scope", "compile"))
                optional = resolve_prop(find_text(d, "optional", "false")).lower() == "true"
                if optional or scope not in ("compile", "runtime", ""):
                    continue
                dg = resolve_prop(find_text(d, "groupId"))
                da = resolve_prop(find_text(d, "artifactId"))
                dv = resolve_prop(find_text(d, "version"))
                if not dv:
                    dv = mgmt.get((dg, da), "")
                dv = clean_version(dv)
                if not dg or not da or not dv or "${" in dv:
                    continue
                # Skip JVM-only / desktop-only Kotlin/JetBrains annotations that aren't needed at runtime
                deps.append((dg, da, dv))

    return packaging, props, deps, mgmt


def main():
    ready_file = os.path.join(CACHE_DIR, "ready")
    if os.path.exists(ready_file):
        with open(ready_file) as f:
            if f.read().strip() == ROOT_SIG:
                return

    m2_dir = os.path.join(CACHE_DIR, "m2")
    os.makedirs(m2_dir, exist_ok=True)

    # Resolve transitive graph, keeping the highest version per (group, artifact).
    selected = {}
    packaging_map = {}
    queue = list(ROOTS)
    visited = set()

    while queue:
        g, a, v = queue.pop(0)
        v = clean_version(v)
        if (g, a, v) in visited:
            continue
        visited.add((g, a, v))

        prev = selected.get((g, a))
        if prev is not None and version_key(prev) >= version_key(v):
            continue
        selected[(g, a)] = v

        pom_path = os.path.join(m2_dir, g, a, v, f"{a}-{v}.pom")
        if not download(g, a, v, "pom", pom_path):
            raise RuntimeError(f"Could not download POM for {g}:{a}:{v}")

        pkg, _, deps, _ = parse_pom(pom_path, m2_dir)
        packaging_map[(g, a)] = pkg
        for dg, da, dv in deps:
            queue.append((dg, da, dv))

    # Clean output directories
    jars_dir = os.path.join(CACHE_DIR, "jars")
    res_dir = os.path.join(CACHE_DIR, "res")
    manifests_dir = os.path.join(CACHE_DIR, "manifests")
    for d in (jars_dir, res_dir, manifests_dir):
        if os.path.exists(d):
            shutil.rmtree(d)
        os.makedirs(d, exist_ok=True)

    extra_packages = []

    for (g, a), v in sorted(selected.items()):
        pkg = packaging_map.get((g, a), "jar")
        if pkg == "pom":
            continue
        ext = "aar" if pkg == "aar" else "jar"
        art_path = os.path.join(m2_dir, g, a, v, f"{a}-{v}.{ext}")
        if not download(g, a, v, ext, art_path):
            # Some artifacts declare default packaging in POM but are actually AARs.
            if ext == "jar" and download(g, a, v, "aar", os.path.join(m2_dir, g, a, v, f"{a}-{v}.aar")):
                ext = "aar"
                art_path = os.path.join(m2_dir, g, a, v, f"{a}-{v}.aar")
            else:
                raise RuntimeError(f"Could not download {ext} for {g}:{a}:{v}")

        safe_name = f"{g}_{a}_{v}"
        if ext == "jar":
            shutil.copy2(art_path, os.path.join(jars_dir, f"{safe_name}.jar"))
        else:
            with zipfile.ZipFile(art_path, "r") as zf:
                names = zf.namelist()
                if "classes.jar" in names:
                    with zf.open("classes.jar") as src, open(
                        os.path.join(jars_dir, f"{safe_name}.jar"), "wb"
                    ) as dst:
                        shutil.copyfileobj(src, dst)
                for idx, n in enumerate(names):
                    if n.startswith("libs/") and n.endswith(".jar"):
                        with zf.open(n) as src, open(
                            os.path.join(jars_dir, f"{safe_name}_lib{idx}.jar"), "wb"
                        ) as dst:
                            shutil.copyfileobj(src, dst)
                has_res = any(n.startswith("res/") and not n.endswith("/") for n in names)
                if has_res:
                    out_res = os.path.join(res_dir, safe_name)
                    for n in names:
                        if n.startswith("res/") and not n.endswith("/"):
                            rel = n[len("res/"):]
                            target = os.path.join(out_res, rel)
                            os.makedirs(os.path.dirname(target), exist_ok=True)
                            with zf.open(n) as src, open(target, "wb") as dst:
                                shutil.copyfileobj(src, dst)
                if "AndroidManifest.xml" in names:
                    mpath = os.path.join(manifests_dir, f"{safe_name}.xml")
                    with zf.open("AndroidManifest.xml") as src, open(mpath, "wb") as dst:
                        shutil.copyfileobj(src, dst)
                    if has_res:
                        mroot = ET.parse(mpath).getroot()
                        mpkg = mroot.attrib.get("package", "")
                        if mpkg and mpkg not in extra_packages:
                            extra_packages.append(mpkg)

    with open(os.path.join(CACHE_DIR, "extra-packages.txt"), "w") as f:
        f.write(":".join(extra_packages))

    with open(ready_file, "w") as f:
        f.write(ROOT_SIG + "\n")

    print(f"Fetched {len(selected)} Android dependencies into {CACHE_DIR}")


if __name__ == "__main__":
    main()
