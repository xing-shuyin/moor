/// <reference types="@testing-library/jest-dom/vitest" />
import { act, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { LiveTextBuffer, useLiveText } from "./live-stream";

/**
 * Guards the ChatView streaming optimization: a state updater that returns the identical state object
 * must not re-render the owning component, so per-frame text deltas only re-render the subscribed leaf.
 */
describe("same-state bailout + live buffer leaves", () => {
	it("does not re-render the parent for repeated identical-state dispatches", () => {
		let renders = 0;
		let dispatch: (() => void) | null = null;
		function Parent() {
			renders += 1;
			const [state, setState] = useState({ structural: false });
			dispatch = () => setState((prev) => (prev.structural ? prev : { ...prev, structural: true }));
			return <span>{state.structural ? "on" : "off"}</span>;
		}
		render(<Parent />);
		expect(renders).toBe(1);
		act(() => dispatch?.());
		expect(renders).toBe(2); // real change → re-render
		// React re-checks once right after a real update (the alternate fiber still carries lanes), then
		// bails out: repeated per-frame no-op dispatches never re-render the owner.
		const afterChange = renders;
		act(() => dispatch?.());
		const settled = renders;
		expect(settled).toBeLessThanOrEqual(afterChange + 1);
		act(() => dispatch?.());
		act(() => dispatch?.());
		act(() => dispatch?.());
		expect(renders).toBe(settled);
	});

	it("re-renders only the leaf that subscribes to the buffer", () => {
		let parentRenders = 0;
		let leafRenders = 0;
		const buffer = new LiveTextBuffer();
		function Leaf() {
			leafRenders += 1;
			const text = useLiveText(buffer);
			return <span data-testid="tail">{text}</span>;
		}
		function Parent() {
			parentRenders += 1;
			return <Leaf />;
		}
		render(<Parent />);
		expect(parentRenders).toBe(1);
		act(() => {
			buffer.append("流式");
		});
		expect(screen.getByTestId("tail").textContent).toBe("流式");
		expect(leafRenders).toBeGreaterThan(1);
		expect(parentRenders).toBe(1);
	});
});
