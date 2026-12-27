import { Component, useEffect, useRef, useState, type ReactNode } from "react";

interface BoundaryState {
	readonly error: string | null;
}

/** 隔离单个插件 UI 崩溃，不影响宿主其余插槽。 */
export class PluginErrorBoundary extends Component<{ pluginId: string; children?: ReactNode }, BoundaryState> {
	state: BoundaryState = { error: null };
	static getDerivedStateFromError(err: unknown): BoundaryState {
		return { error: err instanceof Error ? err.message : String(err) };
	}
	componentDidCatch(error: unknown): void {
		console.warn(`[plugin-ui] ${this.props.pluginId} render failed`, error);
	}
	render() {
		if (this.state.error) {
			return (
				<span className="plugin-slot-error" title={this.state.error}>
					[{this.props.pluginId} UI error]
				</span>
			);
		}
		return this.props.children;
	}
}

/** 用命令式 mount(el) 挂载插件 DOM 并托管 cleanup；不共享宿主 React 实例。 */
export function PluginMountHost({
	mount,
	onError,
}: {
	mount: (el: HTMLElement) => void | (() => void);
	onError?: (message: string) => void;
}) {
	const ref = useRef<HTMLSpanElement | null>(null);
	const mountRef = useRef(mount);
	mountRef.current = mount;
	const onErrorRef = useRef(onError);
	onErrorRef.current = onError;
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		let cleanup: (() => void) | undefined;
		try {
			const result = mountRef.current(el);
			if (typeof result === "function") cleanup = result;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			setError(message);
			onErrorRef.current?.(message);
		}
		return () => {
			try {
				cleanup?.();
			} catch {
				// ignore cleanup failure
			}
		};
	}, []);

	if (error !== null) {
		return (
			<span className="plugin-mount-error" role="alert" title={error}>
				[plugin mount error]
			</span>
		);
	}
	return <span ref={ref} className="plugin-mount-host" style={{ display: "contents" }} />;
}
