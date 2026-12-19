// Chrome waits for the popup document to finish loading before showing it.
window.addEventListener("load", () => {
    setTimeout(async () => {
        try {
            await import("./popup.js");
            document.getElementById("popup-controls").inert = false;
        } catch (error) {
            console.error("[Popup] initialization failed", error);
            const status = document.getElementById("storage-used");
            status.setAttribute("role", "status");
            status.textContent = chrome.i18n.getMessage("popupLoadFailed") || "Could not load popup controls";
        }
    }, 0);
}, { once: true });
