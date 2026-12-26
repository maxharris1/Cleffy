const guidance = 'Your browser is blocking the camera. Allow it in the site settings, then try again.';

export async function checkCallCameraFit(page) {
    const dialog = page.getByRole('dialog', { name: /^Call / });
    const action = dialog.getByRole('button', { name: 'Try again', exact: true });
    const call = dialog.getByRole('button', { name: /^Call / });
    const bounds = await action.evaluate((button) => {
        const alert = button.closest('[role="dialog"]').querySelector('[role="alert"]');
        const paragraph = alert?.querySelector('p');
        if (!paragraph) throw new Error('Missing camera guidance in the call sheet');
        const preview = alert.parentElement.parentElement;
        const viewport = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
        const rect = ({ left, top, right, bottom }) => ({ left, top, right, bottom });
        const clipBounds = (start) => {
            const clip = { ...viewport };
            for (let node = start; node; node = node.parentElement) {
                const { overflowX, overflowY } = window.getComputedStyle(node);
                const box = node.getBoundingClientRect();
                if (node === preview || overflowX !== 'visible') {
                    const left = box.left + node.clientLeft;
                    clip.left = Math.max(clip.left, left);
                    clip.right = Math.min(clip.right, left + node.clientWidth);
                }
                if (node === preview || overflowY !== 'visible') {
                    const top = box.top + node.clientTop;
                    clip.top = Math.max(clip.top, top);
                    clip.bottom = Math.min(clip.bottom, top + node.clientHeight);
                }
            }
            return clip;
        };
        const inside = (box, clip) =>
            box.right > box.left &&
            box.bottom > box.top &&
            box.left >= clip.left &&
            box.top >= clip.top &&
            box.right <= clip.right &&
            box.bottom <= clip.bottom;

        const measureText = (element) => {
            const range = document.createRange();
            range.selectNodeContents(element);
            const lines = Array.from(range.getClientRects(), rect);
            const clip = clipBounds(element);
            const visible = element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
            const fits = visible && lines.length > 0 && lines.every((line) => inside(line, clip));
            return { text: element.innerText, lines, clip, fits };
        };
        const message = measureText(paragraph);
        const additionalGuidance = Array.from(alert.querySelectorAll('p')).slice(1).map(measureText);
        const box = rect(button.getBoundingClientRect());
        const clip = clipBounds(button.parentElement);
        const label = measureText(button);
        const retry = { rect: box, clip, label, fits: preview.contains(button) && inside(box, clip) && label.fits };
        return { viewport, preview: rect(preview.getBoundingClientRect()), message, additionalGuidance, retry };
    });

    const callDisabled = (await call.isVisible()) && (await call.isDisabled());
    const retryEnabled = await action.isEnabled();
    const pass =
        bounds.message.text === guidance &&
        bounds.message.fits &&
        bounds.additionalGuidance.every((item) => item.fits) &&
        bounds.retry.fits &&
        retryEnabled &&
        callDisabled;
    return { ...bounds, callDisabled, retryEnabled, pass };
}
