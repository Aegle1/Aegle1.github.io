const picker = document.querySelector("main");
const openButton = document.getElementById("openPhoto");
const input = document.getElementById("photoFile");
const photoError = document.getElementById("photoError");
const runtimeURL = new URL("demo3.js", document.baseURI).href;
let currentImage;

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
}

function showPhoto() {
    photoError.textContent = "";
    picker.inert = true;
    modal.classList.add("open");
    closeBtn.focus();
    canvasElement.style.visibility = "hidden";
    loadingText.textContent = "Loading...";
    loadingText.style.display = "block";
    reloadBtn.disabled = true;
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
    picker.inert = false;
    photoError.textContent = message;
    openButton.focus();
    if (document.fullscreenElement) document.exitFullscreen();
}

openButton.onclick = () => input.click();
input.onchange = () => {
    const file = input.files[0];
    input.value = "";
    if (!file) return;
    currentImage = URL.createObjectURL(file);
    showPhoto();
};
closeBtn.onclick = () => closePhoto();
reloadBtn.onclick = showPhoto;
