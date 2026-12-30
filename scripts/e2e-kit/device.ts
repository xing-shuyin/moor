/**
 * 设备档案：真机形态的视口 / DPR / 触摸模拟参数。
 * 云真机或已开浏览器（attach 模式）不套用档案，直接用设备自身的 metrics。
 */
export interface DeviceProfile {
	label: string;
	width: number;
	height: number;
	deviceScaleFactor: number;
	mobile: boolean;
	touch: boolean;
}

export const DEVICES = {
	desktop: { label: "desktop-1200x800", width: 1200, height: 800, deviceScaleFactor: 1, mobile: false, touch: false },
	"desktop-wide": { label: "desktop-1440x900", width: 1440, height: 900, deviceScaleFactor: 1, mobile: false, touch: false },
	"iphone-14": { label: "iphone-14-390x844", width: 390, height: 844, deviceScaleFactor: 3, mobile: true, touch: true },
	"pixel-7": { label: "pixel-7-412x915", width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true, touch: true },
	"mobile-390": { label: "390x844", width: 390, height: 844, deviceScaleFactor: 2, mobile: true, touch: true },
	"mobile-360": { label: "360x740", width: 360, height: 740, deviceScaleFactor: 2, mobile: true, touch: true },
} as const satisfies Record<string, DeviceProfile>;

export type DeviceName = keyof typeof DEVICES;

export function resolveDevice(device: DeviceName | DeviceProfile | string | undefined): DeviceProfile {
	if (!device) return DEVICES.desktop;
	if (typeof device === "string") {
		const found = DEVICES[device as DeviceName];
		if (!found) throw new Error(`Unknown device "${device}". Known: ${Object.keys(DEVICES).join(", ")}`);
		return found;
	}
	return device;
}
