import { Slot } from "../slots";

/**
 * Top bar shell: all controls are contributed through the `topbar.primary` slot
 * (align="start" on the left, align="end" on the right), mirroring the original topbar slot.
 */
export function TopBar() {
	return (
		<header className="topbar">
			<div className="topbar-left">
				<Slot slot="topbar.primary" align="start" />
			</div>
			<div className="topbar-right">
				<Slot slot="topbar.primary" align="end" />
			</div>
		</header>
	);
}
