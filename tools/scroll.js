// A slower, eased scroll than the browser's own smooth scrolling, for lists that follow playback.

/** How long a scroll takes, in milliseconds. */
const DURATION = 700;

/** @type {WeakMap<HTMLElement, number>} the animation frame running per element */
const running = new WeakMap();

/** @param {number} t 0–1 */
const ease = t => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

/**
 * Scrolls an element to `top`, easing in and out. A new scroll takes over from one still running, and the mouse
 * wheel stops it.
 * @param {HTMLElement} element @param {number} top
 */
export function scrollSmoothly(element, top) {
    cancelAnimationFrame(running.get(element) ?? 0);
    const from = element.scrollTop;
    const to = Math.max(0, Math.min(top, element.scrollHeight - element.clientHeight));
    if (Math.abs(to - from) < 1) {
        return;
    }
    if (!running.has(element)) {
        element.addEventListener("wheel", () => cancelAnimationFrame(running.get(element) ?? 0), { passive: true });
    }
    const start = performance.now();
    const frame = () => {
        const t = Math.min(1, (performance.now() - start) / DURATION);
        element.scrollTop = from + (to - from) * ease(t);
        running.set(element, t < 1 ? requestAnimationFrame(frame) : 0);
    };
    running.set(element, requestAnimationFrame(frame));
}
