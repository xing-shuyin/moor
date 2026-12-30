/**
 * Swallow the click the browser synthesizes after a touch that dismissed a floating menu, so the row
 * underneath the finger (chat message action, file row, conversation row…) is not activated by the
 * same tap. Used by `ContextMenu` and `Dropdown`.
 */
let releaseClickSwallow: (() => void) | null = null;

export function armClickSwallow(): void {
	releaseClickSwallow?.();
	let timer = 0;
	function release() {
		document.removeEventListener("click", swallow, true);
		window.clearTimeout(timer);
		if (releaseClickSwallow === release) releaseClickSwallow = null;
	}
	function swallow(event: Event) {
		event.stopPropagation();
		event.preventDefault();
		release();
	}
	document.addEventListener("click", swallow, true);
	timer = window.setTimeout(release, 400);
	releaseClickSwallow = release;
}
