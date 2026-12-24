import { Slot } from "../slots";

/**
 * Bottom bar / status bar shell: items come from the `bottombar` slot
 * (align="start" | "center" | "end"), matching the original FooterBar slot.
 */
export function StatusBar() {
	return (
		<footer className="statusbar">
			<div className="group">
				<Slot slot="bottombar" align="start" />
			</div>
			<div className="group">
				<Slot slot="bottombar" align="center" />
				<Slot slot="bottombar" align="end" />
			</div>
		</footer>
	);
}
