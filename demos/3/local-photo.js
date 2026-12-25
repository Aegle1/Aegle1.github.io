// Check the JPEG header before passing files to the native loader, which throws
// on ordinary JPEGs. The actual image may cover only part of the full sphere.
async function hasPanoramaMetadata(file) {
    const bytes = new Uint8Array(await file.slice(0, 1024 * 1024).arrayBuffer());
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;

    const namespace = "http://ns.google.com/photos/1.0/panorama/";
    const header = "http://ns.adobe.com/xap/1.0/\0";
    for (let pos = 2; bytes[pos] === 0xff;) {
        while (bytes[pos] === 0xff) pos++;
        const marker = bytes[pos++];
        if (marker === 0xda || marker === 0xd9) break;
        const size = bytes[pos] * 256 + bytes[pos + 1];
        if (size < 2 || pos + size > bytes.length) break;
        const segment = bytes.subarray(pos + 2, pos + size);
        pos += size;
        if (marker !== 0xe1) continue;
        const data = new TextDecoder().decode(segment);
        if (!data.startsWith(header)) continue;

        const xml = new DOMParser().parseFromString(data.slice(header.length), "application/xml");
        const descriptions = Array.from(xml.getElementsByTagNameNS("*", "Description"));
        function field(name) {
            return descriptions.find(node => node.hasAttributeNS(namespace, name))
                ?.getAttributeNS(namespace, name) ??
                xml.getElementsByTagNameNS(namespace, name)[0]?.textContent.trim();
        }
        if (field("ProjectionType")?.toLowerCase() !== "equirectangular") return false;
        return ["Width", "Height"].every((axis, i) => {
            const full = Number(field("FullPano" + axis + "Pixels"));
            const crop = Number(field("CroppedAreaImage" + axis + "Pixels"));
            const offset = Number(field(i ? "CroppedAreaTopPixels" : "CroppedAreaLeftPixels"));
            return [full, crop, offset].every(Number.isSafeInteger) &&
                offset >= 0 && crop > 0 && offset + crop <= full;
        });
    }
    return false;
}

function setupLocalPhoto(open) {
    const button = document.getElementById("openPhoto");
    const input = document.getElementById("photoFile");
    let url;
    function release() {
        if (url) URL.revokeObjectURL(url);
        url = undefined;
    }
    button.onclick = () => input.click();
    input.onchange = async () => {
        const file = input.files[0];
        if (!file) return;
        input.value = "";
        button.disabled = true;
        try {
            if (!await hasPanoramaMetadata(file)) {
                alert("Choose an equirectangular JPEG with Google Photo Sphere (GPano) metadata.");
                return;
            }
            const image = new Image();
            const candidate = URL.createObjectURL(file);
            try {
                // Let the viewer do the full decode, especially for large panoramas.
                await new Promise((resolve, reject) => {
                    image.onload = resolve;
                    image.onerror = reject;
                    image.src = candidate;
                });
            } catch (error) {
                URL.revokeObjectURL(candidate);
                throw error;
            }
            release();
            url = candidate;
            open(url);
        } catch {
            alert("Unable to open this photo. Try another Photo Sphere JPEG.");
        } finally {
            button.disabled = false;
        }
    };
    return release;
}
