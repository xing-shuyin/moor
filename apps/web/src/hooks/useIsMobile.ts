import { useEffect, useState } from "react";

/** Narrow phone viewport breakpoint shared by mobile navigation and settings drill-down. */
export const MOBILE_MEDIA_QUERY = "(max-width: 820px)";

export function useIsMobile(): boolean {
	const [isMobile, setIsMobile] = useState(() =>
		typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(MOBILE_MEDIA_QUERY).matches : false,
	);

	useEffect(() => {
		if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
		const mql = window.matchMedia(MOBILE_MEDIA_QUERY);
		const update = () => setIsMobile(mql.matches);
		update();
		mql.addEventListener("change", update);
		return () => mql.removeEventListener("change", update);
	}, []);

	return isMobile;
}
