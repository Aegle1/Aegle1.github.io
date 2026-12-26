// JPEG metadata removal and upload limits

// Build new XMP from typed viewing parameters. Never copy source XML into the upload.
const panoNS = "http://ns.google.com/photos/1.0/panorama/";
const xmpHeader = "http://ns.adobe.com/xap/1.0/\0";

class PhotoSizeError extends Error {}

function checkDimensions(width, height) {
    if (width > 32768 || height > 16384)
        throw new PhotoSizeError("Sharing supports photos up to 32,768 × 16,384 pixels.");
}

function panoramaPacket(xml) {
    if (/<!DOCTYPE/i.test(xml)) throw Error();
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    if (doc.querySelector("parsererror")) throw Error();
    const fields = new Map();
    const geometry = [
        "FullPanoWidthPixels", "FullPanoHeightPixels",
        "CroppedAreaImageWidthPixels", "CroppedAreaImageHeightPixels",
        "CroppedAreaLeftPixels", "CroppedAreaTopPixels"
    ];
    const angles = [
        "PoseHeadingDegrees", "PosePitchDegrees", "PoseRollDegrees",
        "InitialViewHeadingDegrees", "InitialViewPitchDegrees", "InitialViewRollDegrees",
        "InitialHorizontalFOVDegrees", "InitialVerticalFOVDegrees"
    ];
    function collect(node) {
        if (node.namespaceURI !== panoNS) return;
        const key = node.localName;
        const value = node.textContent.trim();
        if (key === "ProjectionType") {
            if (value !== "equirectangular") throw Error();
        } else if (geometry.includes(key)) {
            if (!/^\d{1,8}$/.test(value)) throw Error();
        } else if (angles.includes(key)) {
            if (!/^[+-]?\d{1,3}(\.\d{1,16})?$/.test(value)) throw Error();
        } else return;
        fields.set(key, value);
    }
    for (const element of doc.getElementsByTagName("*")) {
        collect(element);
        for (const attribute of element.attributes) collect(attribute);
    }
    if (!fields.has("ProjectionType") || !geometry.every(key => fields.has(key))) throw Error();
    checkDimensions(Number(fields.get("FullPanoWidthPixels")), Number(fields.get("FullPanoHeightPixels")));
    checkDimensions(Number(fields.get("CroppedAreaImageWidthPixels")), Number(fields.get("CroppedAreaImageHeightPixels")));
    const attrs = Array.from(fields, ([key, value]) => `GPano:${key}="${value}"`).join(" ");
    const packet = new TextEncoder().encode(xmpHeader +
        `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
        <rdf:Description rdf:about="" xmlns:GPano="${panoNS}" GPano:UsePanoramaViewer="True" ${attrs}/>
        </rdf:RDF></x:xmpmeta>`);
    const length = packet.length + 2;
    return new Blob([new Uint8Array([255, 225, length >> 8, length & 255]), packet]);
}

// Removing a non-default EXIF orientation would rotate or mirror the shared image.
function checkOrientation(payload) {
    const view = new DataView(payload.buffer, payload.byteOffset + 6, payload.length - 6);
    const little = view.getUint16(0) === 0x4949;
    if ((!little && view.getUint16(0) !== 0x4d4d) || view.getUint16(2, little) !== 42) throw Error();
    const start = view.getUint32(4, little);
    const count = view.getUint16(start, little);
    for (let i = 0; i < count; i++) {
        const pos = start + 2 + i * 12;
        if (view.getUint16(pos, little) === 0x0112 && view.getUint16(pos + 8, little) > 1)
            throw Error();
    }
}

async function sanitizePhoto(file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes[0] !== 255 || bytes[1] !== 216) throw Error();
    const parts = [];
    let packet, frame = false, scan = false;
    let pos = 2;
    while (pos < bytes.length) {
        const start = pos;
        if (bytes[pos++] !== 255) throw Error();
        while (bytes[pos] === 255) pos++;
        const marker = bytes[pos++];
        if (marker === 0xd9) {
            if (!packet || !frame || !scan) throw Error();
            // Discard any appended thumbnail, video or other data after EOI.
            return new Blob([bytes.subarray(0, 2), packet, ...parts, bytes.subarray(start, pos)],
                { type: "image/jpeg" });
        }
        const length = (bytes[pos] << 8) | bytes[pos + 1];
        if (length < 2 || pos + length > bytes.length) throw Error();
        const payload = bytes.subarray(pos + 2, pos + length);
        pos += length;
        if (marker === 0xe1) {
            const prefix = new TextDecoder().decode(payload.subarray(0, xmpHeader.length));
            if (prefix.startsWith("Exif\0\0")) checkOrientation(payload);
            if (prefix === xmpHeader) {
                if (packet) throw Error();
                packet = panoramaPacket(new TextDecoder("utf-8", { fatal: true })
                    .decode(payload.subarray(xmpHeader.length)));
            }
        }
        // Drop every APP segment (including ICC, IPTC, EXIF and XMP) and COM.
        if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) continue;
        if (![0xc0, 0xc1, 0xc2, 0xc4, 0xda, 0xdb, 0xdd].includes(marker)) throw Error();
        if (marker <= 0xc2) {
            if (frame || payload.length < 6) throw Error();
            const height = (payload[1] << 8) | payload[2];
            const width = (payload[3] << 8) | payload[4];
            if (!width || !height) throw Error();
            checkDimensions(width, height);
            frame = true;
        }
        if (marker === 0xda) {
            scan = true;
            // Preserve compressed data, including escaped FF bytes and restart markers.
            // Resume parsing between progressive scans to strip metadata there too.
            while (true) {
                pos = bytes.indexOf(255, pos);
                if (pos < 0) throw Error();
                const next = bytes[pos + 1];
                if (next !== 0 && !(next >= 0xd0 && next <= 0xd7)) break;
                pos += 2;
            }
        }
        parts.push(bytes.subarray(start, pos));
    }
    throw Error();
}

// Viewer initialization and controls

const modal = document.getElementById("modal");
const canvasElement = document.getElementById('canvas');
canvasElement.addEventListener("contextmenu", event => event.preventDefault());
const loadingText = document.getElementById("loadingText");
const overlayMsg = document.getElementById("overlayMsg");
const closeBtn = document.getElementById("closeBtn");
const fullscreenBtn = document.getElementById("fullscreenBtn")
const reloadBtn = document.getElementById("reloadBtn")
let loadImage;

const runtimeStatus = document.getElementById("runtimeStatus");
const startup = document.getElementById("startup");
const phase = document.getElementById("phase");
const downloadBar = document.getElementById("download");
const sharedId = new URLSearchParams(location.search).get("id");
const waitingForPhoto = Boolean(sharedId);
const actions = document.getElementById("actions");
actions.hidden = waitingForPhoto;
const openButton = document.getElementById("openPhoto");
if (waitingForPhoto) {
    startup.hidden = false;
    phase.textContent = "Opening shared photo…";
}

function viewerFailed() {
    runtimeStatus.hidden = true;
    startup.hidden = true;
    actions.hidden = true;
    photoError.textContent = "The viewer failed to start. Refresh the page to retry.";
}

var Module = {
    onAbort: viewerFailed,
    canvas: canvasElement,
    locateFile: name => new URL(name, document.baseURI).href
};

// Count decoded WASM bytes as the browser compiles the same stream.
if (window.TransformStream && WebAssembly.instantiateStreaming) {
    Module.instantiateWasm = async (imports, ready) => {
        try {
            const response = await fetch(Module.locateFile("demo4.wasm"));
            if (!response.ok) throw Error("Runtime download failed");
            // Compressed responses report the wire size. Use the bundled binary size instead.
            const total = (!response.headers.get("Content-Encoding") &&
                Number(response.headers.get("Content-Length"))) || 2874022;
            let loaded = 0;
            const stream = response.body.pipeThrough(new TransformStream({
                transform(chunk, controller) {
                    loaded += chunk.byteLength;
                    const percent = Math.min(99, Math.floor(100 * loaded / total));
                    runtimeStatus.textContent = `Loading runtime… ${percent}%`;
                    controller.enqueue(chunk);
                }
            }));
            const wasm = new Response(stream, { headers: { "Content-Type": "application/wasm" } });
            const result = await WebAssembly.instantiateStreaming(wasm, imports);
            ready(result.instance, result.module);
        } catch {
            viewerFailed();
        }
    };
} else {
    runtimeStatus.textContent = "Loading runtime…";
}

// https://www.khronos.org/webgl/wiki/HandlingHighDPI
const observer = new ResizeObserver(resizeTheCanvasToDisplaySize)
observer.observe(canvasElement);
function resizeTheCanvasToDisplaySize(entries) {
    const entry = entries[0];
    let width;
    let height;
    if (entry.devicePixelContentBoxSize) {
        width = entry.devicePixelContentBoxSize[0].inlineSize;
        height = entry.devicePixelContentBoxSize[0].blockSize;
    }
    else if (entry.contentBoxSize) {
        // fallback for Safari that will not always be correct
        width = Math.round(entry.contentBoxSize[0].inlineSize * devicePixelRatio);
        height = Math.round(entry.contentBoxSize[0].blockSize * devicePixelRatio);
    }
    canvasElement.width = width;
    canvasElement.height = height;
    overlayMsg.textContent = `${width}x${height}`;
}

function onImageReady() {
    finishLoading();
    share.disabled = false;
    canvasElement.style.visibility = "";
    loadingText.style.display = "none";
}

function onImageLoaded() {
    loadingText.textContent = "Initializing...";
}

function onImageLoadFailure() {
    if (currentImage) closePhoto("Unsupported photo format. Choose a JPEG with Google Photo Sphere metadata.");
}

function onImageLoading(percent) {
    percent = percent.toFixed(2);
    loadingText.textContent = `Loading... ${percent}%`;
}

Module.onRuntimeInitialized = () => {
    runtimeStatus.hidden = true;
    loadImage = Module.cwrap("load_image", null, ["string"]);
    if (currentImage) showPhoto();
};

fullscreenBtn.addEventListener("click", function (e) {
    if (!document.fullscreenElement) {
        modal.requestFullscreen();
    }
    else {
        document.exitFullscreen();
    }
})

const picker = document.querySelector("main");
const input = document.getElementById("photoFile");
const photoError = document.getElementById("photoError");
const runtimeURL = new URL("demo4.js", document.baseURI).href;
let currentImage;
window.addEventListener("error", event => {
    if (event.target instanceof HTMLScriptElement && event.target.src === runtimeURL) viewerFailed();
}, true);

// TODO: Catch validation exceptions in the WASM application and call
// onImageLoadFailure directly. This temporary listener recovers the UI,
// but cannot unwind the native exception or free its storage.
function handleViewerError(event) {
    if (event.filename !== runtimeURL || typeof event.error !== "number") return;
    event.preventDefault();
    onImageLoadFailure();
}

function finishLoading() {
    window.removeEventListener("error", handleViewerError);
    reloadBtn.disabled = false;
    fullscreenBtn.disabled = false;
}

function showPhoto() {
    share.hidden = !localFile;
    share.disabled = true;
    photoError.textContent = "";
    picker.inert = true;
    modal.classList.add("open");
    modal.focus({ preventScroll: true });
    canvasElement.style.visibility = "hidden";
    loadingText.textContent = "Loading...";
    loadingText.style.display = "block";
    reloadBtn.disabled = true;
    fullscreenBtn.disabled = true;
    window.addEventListener("error", handleViewerError);
    try {
        loadImage(currentImage);
    } catch (error) {
        onImageLoadFailure();
        if (typeof error !== "number") throw error;
    }
}

function closePhoto(message = "") {
    finishLoading();
    canvasElement.style.visibility = "hidden";
    modal.classList.remove("open");
    URL.revokeObjectURL(currentImage);
    currentImage = undefined;
    localFile = null;
    shared = null;
    share.hidden = true;
    history.replaceState(null, "", location.pathname);
    picker.inert = false;
    photoError.textContent = message;
    actions.hidden = false;
    openButton.focus();
    if (document.fullscreenElement) document.exitFullscreen();
}

function queuePhoto(blob) {
    downloadBar.hidden = true;
    actions.hidden = true;
    currentImage = URL.createObjectURL(blob);
    startup.hidden = true;
    if (loadImage) showPhoto();
}

openButton.onclick = () => input.click();
input.onchange = () => {
    const file = input.files[0];
    input.value = "";
    if (!file) return;
    localFile = file;
    photoError.textContent = "";
    queuePhoto(file);
};
closeBtn.onclick = () => {
    // Keep the shared URL in browser history so Back restores the viewer.
    if (!localFile && location.search && sharedId) {
        location.assign(location.pathname);
        return;
    }
    closePhoto();
};
reloadBtn.onclick = showPhoto;

// Photo sharing, downloads and browser storage

const api = "https://photosphere-api.aegle1.workers.dev/photos";
const sitekey = "0x4AAAAAAHCSLVP8vWAY02Ns";
const byId = id => document.getElementById(id);
const share = byId("share"), panel = byId("panel"), upload = byId("upload");
const link = byId("link"), copy = byId("copy"), message = byId("status");
let localFile, shared, widget, token, busy = false;

// Cache Storage does not enforce HTTP freshness. Store an explicit deadline
// and discard expired entries on each visit, even when opening a different link.
const photoCache = "demo4-shared-photos-v1";
async function cachedPhoto(url) {
    try {
        const cache = await caches.open(photoCache);
        const keys = await cache.keys();
        let hit;
        for (const key of keys) {
            const response = await cache.match(key);
            if (!response) continue;
            if (!(Number(response.headers.get("X-Valid-Until")) > Date.now())) {
                await cache.delete(key);
            } else if (key.url === url) {
                hit = response;
            }
        }
        if (hit) return await hit.blob();
    } catch {
        // Storage may be unavailable in private browsing.
    }
}

async function savePhoto(url, xhr, started) {
    const policy = xhr.getResponseHeader("Cache-Control") || "";
    const seconds = Number(policy.match(/\bmax-age=(\d+)/i)?.[1]);
    if (!seconds || /no-store|no-cache/i.test(policy)) return;
    const date = Date.parse(xhr.getResponseHeader("Date"));
    const age = Number(xhr.getResponseHeader("Age")) || 0;
    const deadline = Math.min(started - age * 1000, date || started) + Math.min(seconds, 86400) * 1000;
    if (deadline <= Date.now()) return;
    const cache = await caches.open(photoCache);
    // Bound retained data to three shared photos (at most 75 MB).
    const keys = (await cache.keys()).filter(key => key.url !== url);
    for (const key of keys.slice(0, -2)) await cache.delete(key);
    await cache.put(url, new Response(xhr.response, {
        headers: { "X-Valid-Until": String(deadline), "Content-Type": "image/jpeg" }
    }));
}

function downloadPhoto(id) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        const url = api + "/" + id;
        const started = Date.now();
        xhr.open("GET", url);
        xhr.responseType = "blob";
        downloadBar.hidden = false;
        downloadBar.removeAttribute("value");
        let timer;
        function watchForStall() {
            clearTimeout(timer);
            timer = setTimeout(() => xhr.abort(), 120000);
        }
        xhr.onprogress = event => {
            watchForStall();
            const total = event.lengthComputable ? event.total :
                Number(xhr.getResponseHeader("X-Photo-Size"));
            const mb = (event.loaded / 1e6).toFixed(1);
            if (total >= event.loaded && total > 0 && total <= 25_000_000) {
                const percent = Math.min(99, Math.floor(100 * event.loaded / total));
                downloadBar.value = percent;
                phase.textContent = `Downloading photo… ${percent}% (${mb} of ${(total / 1e6).toFixed(1)} MB)`;
            } else {
                downloadBar.removeAttribute("value");
                phase.textContent = `Downloading photo… ${mb} MB received`;
            }
        };
        xhr.onload = () => {
            if (xhr.status === 404) return resolve(null);
            if (xhr.status !== 200 || xhr.response?.type !== "image/jpeg")
                return reject(new Error("Could not download the photo (HTTP " + xhr.status + ")."));
            downloadBar.value = 100;
            savePhoto(url, xhr, started).catch(() => {});
            resolve(xhr.response);
        };
        xhr.onerror = () => reject(new Error("Could not download the photo. Check your connection and refresh."));
        xhr.onabort = () => reject(new Error("Download stalled for 2 minutes. Refresh to retry."));
        xhr.onloadend = () => clearTimeout(timer);
        xhr.send();
        watchForStall();
    });
}

async function openShared(id) {
    try {
        if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid sharing link.");
        const cached = await cachedPhoto(api + "/" + id);
        if (cached) return queuePhoto(cached);
        for (const delay of [0, 1500, 3500]) {
            if (delay) {
                phase.textContent = "Waiting for the shared photo…";
                await new Promise(resolve => setTimeout(resolve, delay));
            }
            phase.textContent = "Connecting to photo storage…";
            const photo = await downloadPhoto(id);
            if (photo) return queuePhoto(photo);
        }
        photoError.textContent = "Photo missing or expired. For a new link, try refreshing in a minute.";
    } catch (error) {
        photoError.textContent = error.message;
    }
    downloadBar.hidden = true;
    startup.hidden = true;
    actions.hidden = false;
}

if (sharedId) openShared(sharedId);
else cachedPhoto();

const storageKey = "demo4.photosphere.links.v1";
let prepared, fingerprint;

function readLinks() {
    try {
        const records = JSON.parse(localStorage.getItem(storageKey) || "[]");
        const active = records.filter(r => r && typeof r.hash === "string" &&
            /^[a-f0-9-]{36}$/.test(r.id) && Number.isInteger(r.bytes) &&
            Number.isFinite(r.expiration) && r.expiration * 1000 > Date.now());
        if (active.length !== records.length) localStorage.setItem(storageKey, JSON.stringify(active));
        return active;
    } catch {
        return [];
    }
}

function linkFor(record) {
    const url = new URL(location.pathname, location.origin);
    url.searchParams.set("id", record.id);
    return url.href;
}

function refreshLinks() {
    const links = readLinks();
    if (!links.length) {
        byId("savedLinks").textContent = "No shared links yet.";
        return;
    }
    byId("savedLinks").replaceChildren(...links.map(record => {
        const a = document.createElement("a");
        a.href = linkFor(record);
        a.textContent = (record.bytes / 1e6).toFixed(1) + " MB · Expires " +
            new Date(record.expiration * 1000).toLocaleString();
        return a;
    }));
}
byId("recent").ontoggle = () => { if (byId("recent").open) refreshLinks(); };
window.addEventListener("storage", refreshLinks);
refreshLinks();

function showLink(reused = false) {
    byId("heading").textContent = reused ? "Existing sharing link" : "Photo shared";
    byId("notice").hidden = true;
    link.value = linkFor(shared);
    link.hidden = copy.hidden = false;
    upload.hidden = true;
    message.textContent = "Link expires " + new Date(shared.expiration * 1000).toLocaleString();
}

function verify() {
    if (!panel.open || shared || !prepared || widget !== undefined) return;
    widget = turnstile.render("#challenge", {
        sitekey, action: "share", size: "flexible", theme: "dark",
        callback(value) {
            token = value;
            upload.disabled = busy;
        },
        "expired-callback"() { upload.disabled = true; },
        "error-callback"() {
            upload.disabled = true;
            message.textContent = "Verification failed. Close and retry.";
        }
    });
}

share.onclick = async () => {
    byId("heading").textContent = "Share for 7 days";
    byId("notice").hidden = false;
    panel.showModal();
    message.textContent = "";
    upload.disabled = link.hidden = copy.hidden = true;
    upload.hidden = false;
    if (shared?.expiration * 1000 > Date.now()) return showLink(true);
    shared = null;
    if (localFile.size > 25_000_000) {
        message.textContent = "Only photos up to 25 MB can be shared.";
        return;
    }
    busy = byId("dismiss").disabled = true;
    message.textContent = "Removing metadata and checking for a saved link…";
    try {
        prepared = await sanitizePhoto(localFile);
        if (prepared.size > 25_000_000) {
            message.textContent = "The prepared photo exceeds 25 MB. Nothing was uploaded.";
            return;
        }
        fingerprint = null;
        if (crypto.subtle) {
            const digest = await crypto.subtle.digest("SHA-256", await prepared.arrayBuffer());
            fingerprint = btoa(String.fromCharCode(...new Uint8Array(digest)));
            shared = readLinks().find(r => r.hash === fingerprint);
            if (shared) return showLink(true);
        }
        message.textContent = "";
    } catch (error) {
        message.textContent = error instanceof PhotoSizeError ? error.message :
            "Could not prepare this panorama safely. Nothing was uploaded.";
        return;
    } finally {
        busy = byId("dismiss").disabled = false;
    }
    if (window.turnstile) return verify();
    if (byId("turnstile-script")) return;
    const script = document.createElement("script");
    script.id = "turnstile-script";
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.onload = verify;
    script.onerror = () => {
        script.remove();
        message.textContent = "Could not load verification. Close and retry.";
    };
    document.head.append(script);
};

byId("dismiss").onclick = () => panel.close();
panel.oncancel = event => { if (busy) event.preventDefault(); };
panel.onclose = () => {
    prepared = fingerprint = null;
    if (widget !== undefined) turnstile.remove(widget);
    widget = token = undefined;
};

const transfer = byId("transfer");

// XMLHttpRequest exposes the browser's actual upload progress.
function sendPhoto(photo, verification) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        let timer;
        let sent = false;
        function watchForStall() {
            clearTimeout(timer);
            timer = setTimeout(() => {
                reject(new Error(sent
                    ? "No confirmation after 2 minutes. The photo may already be stored."
                    : `Upload stalled at ${transfer.value}% for 2 minutes. Check your connection and retry.`));
                xhr.abort();
            }, 120000);
        }
        xhr.upload.onprogress = event => {
            const percent = Math.min(99, Math.floor(100 * event.loaded / photo.size));
            transfer.value = percent;
            message.textContent = `Uploading… ${percent}%`;
            watchForStall();
        };
        xhr.upload.onload = () => {
            sent = true;
            transfer.value = 100;
            message.textContent = "100% sent. Waiting for confirmation…";
            watchForStall();
        };
        xhr.onloadend = () => clearTimeout(timer);
        xhr.onerror = () => reject(new Error(sent
            ? "Connection lost before confirmation. The photo may already be stored."
            : `Upload interrupted at ${transfer.value}%. Check your connection or browser restrictions.`));
        xhr.onload = () => {
            const result = xhr.response;
            if (xhr.status !== 201 || !result?.id || !Number.isFinite(result.expiration)) {
                const reason = result?.message || "Unexpected upload response.";
                reject(new Error(`${reason} (HTTP ${xhr.status})`));
                return;
            }
            resolve(result);
        };
        xhr.open("POST", api);
        xhr.responseType = "json";
        xhr.setRequestHeader("Content-Type", "image/jpeg");
        xhr.setRequestHeader("X-Turnstile-Token", verification);
        transfer.hidden = false;
        transfer.value = 0;
        message.textContent = "Uploading… 0%";
        xhr.send(photo);
        watchForStall();
    });
}

upload.onclick = async () => {
    if (busy || !token || !prepared) return;
    busy = upload.disabled = byId("dismiss").disabled = true;
    try {
        shared = fingerprint && readLinks().find(r => r.hash === fingerprint);
        if (shared) {
            turnstile.remove(widget);
            widget = undefined;
            return showLink(true);
        }
        shared = await sendPhoto(prepared, token);
        shared.bytes = prepared.size;
        turnstile.remove(widget);
        widget = undefined;
        showLink();
        try {
            if (!fingerprint) throw Error();
            const record = { hash: fingerprint, id: shared.id, bytes: shared.bytes, expiration: shared.expiration };
            localStorage.setItem(storageKey, JSON.stringify([record, ...readLinks()]));
            refreshLinks();
        } catch {
            message.textContent += " Copy this link now. This browser couldn't save it.";
        }
    } catch (error) {
        message.textContent = error.message;
    } finally {
        transfer.hidden = true;
        busy = byId("dismiss").disabled = false;
        token = undefined;
        if (!shared) turnstile.reset(widget);
    }
};

copy.onclick = async () => {
    link.select();
    try {
        await navigator.clipboard.writeText(link.value);
        message.textContent = "Link copied.";
    } catch {
        message.textContent = "Copy the selected link manually.";
    }
};
