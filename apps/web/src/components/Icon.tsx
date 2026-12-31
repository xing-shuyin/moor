import type { CSSProperties } from "react";
import {
 	Box,
	Archive,
	ArrowDown,
	ArrowRight,
	ArrowUp,
	ArrowUpRight,
	AtSign,
	Bell,
	Bookmark,
	Brain,
	Camera,
	ChartColumn,
	Check,
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	ChevronUp,
	CircleHelp,
	Clipboard,
	Clock,
	Code,
	Copy,
	Cpu,
	Database,
	Download,
	ExternalLink,
	Eye,
	EyeOff,
	Feather,
	File,
	FilePlus,
	FileText,
	Folder,
	FolderOpen,
	FolderPlus,
	Gauge,
	GitBranch,
	Globe,
	HardDrive,
	House,
	Image as ImageIcon,
	Keyboard,
	Layers,
	Link,
	List,
	LoaderCircle,
	Lock,
	Ellipsis,
	Maximize2,
	Minimize2,
	MessageSquare,
	MessageSquareQuote,
	Minus,
	Monitor,
	Moon,
	PanelLeft,
	PanelRight,
	Paperclip,
	Pause,
	Pencil,
	Play,
	Plus,
	RefreshCw,
	RotateCcw,
	Save,
	Scissors,
	Search,
	Server,
	Settings,
	ShieldCheck,
	Square,
	SquareTerminal,
	Sun,
	Tag,
	TriangleAlert,
	Timer,
	Trash2,
	Type as TypeIcon,
	Undo2,
	Upload,
	Volume2,
	VolumeX,
	Wrench,
	Workflow,
	X,
	Zap,
	ZoomIn,
	ZoomOut,
	type LucideIcon,
} from "lucide-react";

/** Semantic icon names used across the app → Lucide icons (consistent 24px grid / refined strokes). */
const ICONS: Record<string, LucideIcon> = {
	chat: MessageSquare,
	shield: ShieldCheck,
	folder: Folder,
	"folder-open": FolderOpen,
	"folder-plus": FolderPlus,
	"file-plus": FilePlus,
	"message-quote": MessageSquareQuote,
	clock: Clock,
	alert: TriangleAlert,
	layers: Layers,
	cpu: Cpu,
	brain: Brain,
	plus: Plus,
	search: Search,
	settings: Settings,
	sun: Sun,
	"chevron-down": ChevronDown,
	"chevron-right": ChevronRight,
	"chevron-left": ChevronLeft,
	"chevron-up": ChevronUp,
	send: ArrowUp,
	"arrow-up": ArrowUp,
	"arrow-down": ArrowDown,
	"arrow-right": ArrowRight,
	stop: Square,
	"stop-outline": Square,
	file: File,
	box: Box,
	"file-text": FileText,
	trash: Trash2,
	archive: Archive,
	edit: Pencil,
	refresh: RefreshCw,
	x: X,
	play: Play,
	pause: Pause,
	server: Server,
	terminal: SquareTerminal,
	check: Check,
	copy: Copy,
	"panel-right": PanelRight,
	"panel-left": PanelLeft,
	image: ImageIcon,
	globe: Globe,
	link: Link,
	save: Save,
	spinner: LoaderCircle,
	git: GitBranch,
	minus: Minus,
	more: Ellipsis,
	maximize: Maximize2,
	minimize: Minimize2,
	"rotate-ccw": RotateCcw,
	camera: Camera,
	moon: Moon,
	feather: Feather,
	upload: Upload,
	download: Download,
	scissors: Scissors,
	clipboard: Clipboard,
	code: Code,
	eye: Eye,
	"eye-off": EyeOff,
	"zoom-in": ZoomIn,
	"zoom-out": ZoomOut,
	lock: Lock,
	tool: Wrench,
	help: CircleHelp,
	list: List,
	monitor: Monitor,
	home: House,
	bookmark: Bookmark,
	tag: Tag,
	external: ExternalLink,
	at: AtSign,
	paperclip: Paperclip,
	drive: HardDrive,
	"arrow-up-right": ArrowUpRight,
	rectangle: Square,
	type: TypeIcon,
	undo: Undo2,
	workflow: Workflow,
	chart: ChartColumn,
	gauge: Gauge,
	timer: Timer,
	zap: Zap,
	database: Database,
	volume: Volume2,
	"volume-off": VolumeX,
	bell: Bell,
	keyboard: Keyboard,
};

export type IconName = keyof typeof ICONS;

/**
 * Optical normalisation: lucide glyphs leave wildly different amounts of the 24px grid empty, so at
 * the same px size some tools read twice as big as others. Ink bounds measured from lucide's own
 * path data (24px grid, before stroke width):
 *   object glyphs — folder/file/pencil/clock/cpu/triangle 20×20 (0.83) · terminal 16×14 (0.67)
 *                   search/list/link/bookmark/square 18×18 (0.75) · code 20×12
 *   marks         — check 16×11 (0.67) · x 12×12 (0.50) · plus/arrow-up 14×14 (0.58) · minus 14×0
 * Target ink extent: 0.82 for object glyphs, 0.72 for state marks (they read heavier than their bounds).
 * Nothing dense is scaled down; linear marks (minus, chevrons) keep their native size.
 */
const OPTICAL_SCALE: Record<string, number> = {
	// object glyphs → 0.82
	terminal: 1.23,
	search: 1.09,
	list: 1.09,
	bookmark: 1.09,
	link: 1.1,
	// state marks → 0.72
	check: 1.08,
	x: 1.44,
};

export function Icon({
	name,
	size = 15,
	className,
	style,
	optical = false,
}: {
	name: string;
	size?: number;
	className?: string;
	style?: CSSProperties;
	/** Normalise optical size for glyphs that under-fill the 24px grid (chat tool / thinking icons). */
	optical?: boolean;
}) {
	const Glyph = ICONS[name] ?? FileText;
	const solid = name === "stop";
	const scale = optical ? OPTICAL_SCALE[name] : undefined;
	return (
		<Glyph
			className={className}
			style={
				scale ? { transform: `scale(${scale})`, transformOrigin: "center center", ...style } : style
			}
			size={size}
			strokeWidth={solid ? 1.5 : 1.9}
			fill={solid ? "currentColor" : "none"}
			aria-hidden="true"
			focusable="false"
		/>
	);
}
