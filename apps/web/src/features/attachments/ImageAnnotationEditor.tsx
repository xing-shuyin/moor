import { useEffect, useRef, useState } from "react";
import { errorText } from "../../api";
import { Icon } from "../../components/Icon";
import { annotationPoint, drawImageAnnotation, type AnnotationTool, type ImageAnnotation } from "./annotations";

const TOOLS: readonly { id: AnnotationTool; label: string; icon: string }[] = [
	{ id: "pen", label: "画笔", icon: "edit" },
	{ id: "arrow", label: "箭头", icon: "arrow-up-right" },
	{ id: "rectangle", label: "矩形", icon: "rectangle" },
	{ id: "text", label: "文字", icon: "type" },
];

export interface ImageAnnotationEditorProps {
	src: string;
	onSave: (dataUrl: string) => void | Promise<void>;
	onCancel: () => void;
	saveLabel?: string;
}

/**
 * Canvas image annotation editor (pen / arrow / rectangle / text; color + undo).
 * Saving exports a PNG data URL that the caller uploads back through the existing `.app/uploads/` flow.
 */
export function ImageAnnotationEditor({ src, onSave, onCancel, saveLabel }: ImageAnnotationEditorProps) {
	const canvas = useRef<HTMLCanvasElement>(null);
	const image = useRef<HTMLImageElement | null>(null);
	const draft = useRef<ImageAnnotation | null>(null);
	const pointer = useRef<number | null>(null);
	const alive = useRef(true);
	const [revision, redraw] = useState(0);
	const [marks, setMarks] = useState<ImageAnnotation[]>([]);
	const [tool, setTool] = useState<AnnotationTool>("pen");
	const [color, setColor] = useState("#ef4444");
	const [label, setLabel] = useState("");
	const [ready, setReady] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState("");

	useEffect(() => {
		alive.current = true;
		setReady(false);
		setMarks([]);
		setError("");
		const img = new Image();
		img.crossOrigin = "anonymous";
		img.onload = () => {
			if (!alive.current || !canvas.current) return;
			image.current = img;
			const scale = Math.min(1, 4096 / Math.max(img.naturalWidth, img.naturalHeight));
			canvas.current.width = Math.max(1, Math.round(img.naturalWidth * scale));
			canvas.current.height = Math.max(1, Math.round(img.naturalHeight * scale));
			setReady(true);
			redraw((n) => n + 1);
		};
		img.onerror = () => {
			if (alive.current) setError("图片加载失败：浏览器无法解码该图片（可能是格式不支持、文件损坏或读取被拒绝），无法标注");
		};
		img.src = src;
		return () => {
			alive.current = false;
			img.onload = null;
			img.onerror = null;
			draft.current = null;
			image.current = null;
		};
	}, [src]);

	useEffect(() => {
		const el = canvas.current;
		const ctx = el?.getContext("2d");
		if (!el || !ctx || !image.current) return;
		ctx.clearRect(0, 0, el.width, el.height);
		ctx.drawImage(image.current, 0, 0, el.width, el.height);
		for (const mark of marks) drawImageAnnotation(ctx, mark);
		if (draft.current) drawImageAnnotation(ctx, draft.current);
	}, [marks, revision, ready]);

	const point = (event: React.PointerEvent<HTMLCanvasElement>) =>
		annotationPoint(
			event.clientX,
			event.clientY,
			event.currentTarget.getBoundingClientRect(),
			event.currentTarget.width,
			event.currentTarget.height,
		);

	const stop = (event: React.PointerEvent<HTMLCanvasElement>, commit: boolean) => {
		if (pointer.current !== event.pointerId) return;
		if (commit && draft.current) {
			const mark = draft.current;
			if (mark.tool !== "pen") mark.points = [mark.points[0]!, point(event)];
			setMarks((items) => [...items, mark]);
		}
		draft.current = null;
		pointer.current = null;
		if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
		redraw((n) => n + 1);
	};

	const save = async () => {
		if (!canvas.current || saving) return;
		setSaving(true);
		setError("");
		try {
			await onSave(canvas.current.toDataURL("image/png"));
		} catch (error) {
			if (alive.current) setError(`保存标注图片失败：${errorText(error)}`);
		} finally {
			if (alive.current) setSaving(false);
		}
	};

	return (
		<div className="image-annotation-editor">
			<div className="image-annotation-toolbar" role="toolbar" aria-label="图片标注">
				{TOOLS.map((item) => (
					<button
						key={item.id}
						type="button"
						className={`btn sm${tool === item.id ? " active" : ""}`}
						aria-pressed={tool === item.id}
						disabled={saving}
						onClick={() => setTool(item.id)}
					>
						<Icon name={item.icon} size={12} />
						{item.label}
					</button>
				))}
				<input
					type="color"
					className="image-annotation-color"
					aria-label="标注颜色"
					value={color}
					disabled={saving}
					onChange={(event) => setColor(event.target.value)}
				/>
				{tool === "text" && (
					<input
						type="text"
						className="input image-annotation-text"
						aria-label="标注文字"
						placeholder="输入要标注的文字，然后点击图片放置"
						value={label}
						maxLength={280}
						disabled={saving}
						onChange={(event) => setLabel(event.target.value)}
					/>
				)}
				<button
					type="button"
					className="btn sm"
					disabled={marks.length === 0 || saving}
					onClick={() => setMarks((items) => items.slice(0, -1))}
				>
					<Icon name="undo" size={12} />
					撤销
				</button>
				<button type="button" className="btn sm" disabled={saving} onClick={onCancel}>
					取消
				</button>
				<button type="button" className="btn sm primary" disabled={!ready || marks.length === 0 || saving} onClick={() => void save()}>
					{saveLabel ?? "保存标注"}
				</button>
			</div>
			<p className="image-annotation-hint">
				{tool === "text" ? "先输入文字，再点击图片放置。" : "按住拖动画出标注；颜色和工具可随时切换。"}
			</p>
			{error && (
				<p className="image-annotation-error" role="alert">
					{error}
				</p>
			)}
			<div className="image-annotation-stage">
				<canvas
					ref={canvas}
					className="image-annotation-canvas"
					aria-label="图片标注画布"
					onPointerDown={(event) => {
						if (!ready || saving || pointer.current !== null || (event.pointerType === "mouse" && event.button !== 0)) return;
						const start = point(event);
						const mark: ImageAnnotation = {
							tool,
							color,
							width: Math.max(3, event.currentTarget.width / 300),
							points: [start],
						};
						if (tool === "text") {
							if (label.trim()) setMarks((items) => [...items, { ...mark, text: label.trim() }]);
							return;
						}
						event.preventDefault();
						event.currentTarget.setPointerCapture(event.pointerId);
						pointer.current = event.pointerId;
						draft.current = mark;
						redraw((n) => n + 1);
					}}
					onPointerMove={(event) => {
						if (!draft.current || pointer.current !== event.pointerId) return;
						event.preventDefault();
						const p = point(event);
						draft.current.points = tool === "pen" ? [...draft.current.points, p] : [draft.current.points[0]!, p];
						redraw((n) => n + 1);
					}}
					onPointerUp={(event) => stop(event, true)}
					onPointerCancel={(event) => stop(event, false)}
					onLostPointerCapture={(event) => stop(event, false)}
				/>
			</div>
		</div>
	);
}
