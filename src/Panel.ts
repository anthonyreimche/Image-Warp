// The tool grid is a CSS grid of kit Buttons: the kit has no grid primitive.

import { h, R, api } from "./runtime";
import { WARP_STRENGTH, warpStore, type WarpTool } from "./store";
import { toolIcon } from "./icons";
import { clearWarp } from "./persistence";

/** The side padding Channel Mixer and the core panels give their content. */
const PANEL_PADDING = { padding: 12 };

const TOOLS: { id: WarpTool; label: string }[] = [
	{ id: "push", label: "Push" },
	{ id: "reconstruct", label: "Restore" },
	{ id: "twirl-cw", label: "Twirl CW" },
	{ id: "twirl-ccw", label: "Twirl CCW" },
	{ id: "pucker", label: "Pucker" },
	{ id: "bloat", label: "Bloat" },
	{ id: "turbulence", label: "Turbulence" },
	{ id: "smooth", label: "Smooth" },
	{ id: "freeze", label: "Freeze" },
	{ id: "thaw", label: "Thaw" },
];

export function WarpPanel() {
	const react = R();
	const a = api();
	const store = warpStore();
	const Slider = a.components.Slider;

	const { Button, Stack, tokens } = a.ui;
	const t = a.i18n.useT();
	const brush = a.develop.brush.defaults;

	const warpActive: boolean = store((s) => s.warpActive);
	const tool: WarpTool = store((s) => s.tool);
	const size: number = store((s) => s.size);
	const density: number = store((s) => s.density);
	const pressure: number = store((s) => s.pressure);
	const rate: number = store((s) => s.rate);
	const feather: number = store((s) => s.feather);
	const held = a.develop.useCanvasToolHeld();

	// Another tool took the canvas (crop, masks, heal): the warp finishes.
	react.useEffect(() => {
		if (warpActive && !held) store.getState().setWarpActive(false);
	}, [warpActive, held]);

	if (!warpActive) {
		return h(
			Stack,
			{ gap: 8, style: PANEL_PADDING },
			h(
				Button,
				{
					variant: "primary",
					full: true,
					onClick: () => store.getState().setWarpActive(true),
				},
				// The mask brush's glyph, so the warp brush reads consistently.
				h("span", { "aria-hidden": true }, "✎"),
				t("Warp"),
			),
			h(
				Button,
				{ variant: "secondary", full: true, onClick: () => void clearWarp() },
				t("Clear warp"),
			),
		);
	}

	const toolButton = (option: { id: WarpTool; label: string }) => {
		const selected = tool === option.id;
		return h(
			Button,
			{
				key: option.id,
				variant: "secondary",
				size: "sm",
				active: selected,
				"aria-pressed": selected,
				full: true,
				title: t(option.label),
				onClick: () => store.getState().setTool(option.id),
			},
			h(
				"span",
				{
					style: {
						display: "flex",
						flexDirection: "column",
						alignItems: "center",
						justifyContent: "center",
						gap: "3px",
					},
				},
				toolIcon(option.id),
				h("span", null, t(option.label)),
			),
		);
	};

	const slider = (
		label: string,
		value: number,
		min: number,
		dflt: number,
		onChange: (v: number) => void,
	) =>
		react.createElement(Slider, {
			label: t(label),
			value: Math.round(value * 100),
			min,
			max: label === "Size" ? 50 : 100,
			step: 1,
			defaultValue: Math.round(dflt * 100),
			// While dragging, show the centred reference ring (cleared on release).
			onChange: (v: number) => {
				onChange(v / 100);
				store.getState().setPreviewing(true);
			},
			onCommit: () => store.getState().setPreviewing(false),
		});

	return h(
		Stack,
		{ gap: 8, style: PANEL_PADDING },

		h(
			"div",
			{
				title: t("Drag on the image to warp"),
				style: {
					display: "grid",
					gridTemplateColumns: "repeat(2, 1fr)",
					gap: "4px",
				},
			},
			...TOOLS.map(toolButton),
		),

		h("div", {
			style: {
				height: "1px",
				background: tokens.borderSubtle,
				margin: "2px 0",
			},
		}),

		h(
			Stack,
			{ gap: 2 },
			slider("Size", size, 1, brush.size, (v) => store.getState().setSize(v)),
			slider("Feather", feather, 0, brush.feather, (v) => store.getState().setFeather(v)),
			slider("Density", density, 1, WARP_STRENGTH, (v) => store.getState().setDensity(v)),
			slider("Pressure", pressure, 0, 1, (v) => store.getState().setPressure(v)),
			slider("Rate", rate, 1, WARP_STRENGTH, (v) => store.getState().setRate(v)),
		),

		h(
			Button,
			{
				variant: "secondary",
				full: true,
				onClick: () => store.getState().setWarpActive(false),
			},
			t("Done"),
		),
	);
}
