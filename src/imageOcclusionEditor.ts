/**
 * Editor for drawing occlusion masks on an image.
 *
 * Layout: a toolbar (question, mode, undo), the image with masks on the left, and the list of
 * cards on the right, one row per mask with its number and an optional answer label.
 *
 * Drawing: drag on the image to add a mask · click to select · drag to move · drag a handle to
 * resize · Delete removes the selected mask · Mod+Z undoes · Mod+Enter saves.
 */

import { App, Modal, Notice, setIcon, setTooltip } from "obsidian";
import type { OcclusionMask, OcclusionMode } from "./imageOcclusionParser";

const HANDLE_SIZE = 9; // px, square resize handles
const MIN_MASK_PX = 8; // smallest mask you can draw, in screen px
const BADGE_RADIUS = 11;

type HandleId = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

const HANDLE_CURSORS: Record<HandleId, string> = {
	nw: "nwse-resize", se: "nwse-resize", ne: "nesw-resize", sw: "nesw-resize",
	n: "ns-resize", s: "ns-resize", e: "ew-resize", w: "ew-resize",
};

export interface OcclusionEditorResult {
	header: string;
	mode: OcclusionMode;
	masks: OcclusionMask[];
}

export interface OcclusionEditorOptions {
	imageData: ArrayBuffer;
	imageName: string;
	masks: OcclusionMask[];
	header: string;
	mode: OcclusionMode;
	/** True when the image is not occluded yet (changes the title and save button). */
	isNew: boolean;
	onSave: (result: OcclusionEditorResult) => void;
	/** When set, a "Remove occlusion" button turns the block back into a plain image. */
	onRemove?: () => void;
}

type Interaction =
	| { kind: "draw"; x0: number; y0: number; x1: number; y1: number }
	| { kind: "move"; idx: number; mx: number; my: number; orig: OcclusionMask; pushed: boolean }
	| { kind: "resize"; idx: number; handle: HandleId; mx: number; my: number; orig: OcclusionMask; pushed: boolean };

function clamp(v: number, lo: number, hi: number): number {
	return v < lo ? lo : v > hi ? hi : v;
}

function cssVar(name: string, fallback: string): string {
	const v = getComputedStyle(document.body).getPropertyValue(name).trim();
	return v || fallback;
}

export class ImageOcclusionModal extends Modal {
	private masks: OcclusionMask[];
	private header: string;
	private mode: OcclusionMode;
	private nextId: number;
	private history: OcclusionMask[][] = [];

	private img: HTMLImageElement | null = null;
	private stage!: HTMLDivElement;
	private canvas!: HTMLCanvasElement;
	private ctx: CanvasRenderingContext2D | null = null;
	private displayW = 0;
	private displayH = 0;
	private resizeObserver: ResizeObserver | null = null;

	private selected: number | null = null;
	private hovered: number | null = null;
	private interaction: Interaction | null = null;

	private listEl!: HTMLDivElement;
	private countEl!: HTMLSpanElement;
	private saveBtn!: HTMLButtonElement;
	private undoBtn!: HTMLButtonElement;
	private rowEls: HTMLDivElement[] = [];

	private colors = { accent: "#7c5cff", onAccent: "#ffffff", font: "sans-serif" };

	constructor(app: App, private readonly opts: OcclusionEditorOptions) {
		super(app);
		this.masks = opts.masks.map((m) => ({ ...m }));
		this.header = opts.header;
		this.mode = opts.mode;
		this.nextId = this.masks.reduce((max, m) => Math.max(max, m.id), 0) + 1;
	}

	onOpen(): void {
		this.colors = {
			accent: cssVar("--interactive-accent", "#7c5cff"),
			onAccent: cssVar("--text-on-accent", "#ffffff"),
			font: cssVar("--font-interface", "sans-serif"),
		};

		this.modalEl.addClass("aio-modal");
		this.titleEl.empty();
		this.titleEl.createSpan({ text: this.opts.isNew ? "Occlude image" : "Edit occlusion" });
		this.titleEl.createSpan({ cls: "aio-modal-subtitle", text: this.opts.imageName });

		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("aio-modal-content");

		this.buildToolbar(contentEl.createDiv({ cls: "aio-toolbar" }));

		const body = contentEl.createDiv({ cls: "aio-body" });
		this.stage = body.createDiv({ cls: "aio-stage" });
		this.canvas = this.stage.createEl("canvas", { cls: "aio-canvas" });
		this.buildSidePanel(body.createDiv({ cls: "aio-side" }));

		this.buildFooter(contentEl.createDiv({ cls: "aio-footer" }));
		this.registerKeys();
		this.refreshList();

		this.loadImage().catch((e: unknown) => {
			new Notice(`Could not open the image: ${e instanceof Error ? e.message : String(e)}`);
			this.close();
		});
	}

	onClose(): void {
		this.resizeObserver?.disconnect();
		this.contentEl.empty();
	}

	// ── layout ────────────────────────────────────────────────────────────────

	private buildToolbar(bar: HTMLElement): void {
		const question = bar.createEl("input", {
			type: "text",
			cls: "aio-question",
			attr: { placeholder: "Question shown on every card (optional)" },
		});
		question.value = this.header;
		question.addEventListener("input", () => (this.header = question.value));

		const seg = bar.createDiv({ cls: "aio-segmented" });
		const options: [OcclusionMode, string, string][] = [
			["hide-all", "Hide all", "Every mask stays covered; you guess the highlighted one"],
			["hide-one", "Hide one", "Only the mask being tested is covered"],
		];
		const buttons: HTMLButtonElement[] = [];
		const syncButtons = () => buttons.forEach((x, i) => x.toggleClass("is-active", options[i]![0] === this.mode));
		for (const [mode, label, tip] of options) {
			const b = seg.createEl("button", { text: label });
			setTooltip(b, tip);
			b.addEventListener("click", () => {
				this.mode = mode;
				syncButtons();
			});
			buttons.push(b);
		}
		syncButtons();

		this.undoBtn = bar.createEl("button", { cls: "clickable-icon aio-undo" });
		setIcon(this.undoBtn, "undo-2");
		setTooltip(this.undoBtn, "Undo");
		this.undoBtn.addEventListener("click", () => this.undo());
	}

	private buildSidePanel(side: HTMLElement): void {
		const head = side.createDiv({ cls: "aio-side-head" });
		head.createSpan({ text: "Cards" });
		this.countEl = head.createSpan({ cls: "aio-side-count" });
		this.listEl = side.createDiv({ cls: "aio-list" });
	}

	private buildFooter(footer: HTMLElement): void {
		const left = footer.createDiv({ cls: "aio-footer-left" });
		if (this.opts.onRemove) {
			const remove = left.createEl("button", { cls: "aio-remove", text: "Remove occlusion" });
			setTooltip(remove, "Turn this back into a plain image; its Anki cards are deleted on the next sync");
			let armed = false;
			remove.addEventListener("click", () => {
				if (!armed) {
					armed = true;
					remove.setText("Click again to remove");
					remove.addClass("mod-warning");
					return;
				}
				this.opts.onRemove?.();
				this.close();
			});
		}
		left.createSpan({
			cls: "aio-hint",
			text: "Drag to add a mask · drag a mask to move it · Delete removes it",
		});

		const right = footer.createDiv({ cls: "aio-footer-right" });
		right.createEl("button", { text: "Cancel" }).addEventListener("click", () => this.close());
		this.saveBtn = right.createEl("button", { cls: "mod-cta" });
		this.saveBtn.addEventListener("click", () => this.save());
	}

	private registerKeys(): void {
		const inInput = () => document.activeElement instanceof HTMLInputElement;
		const onDelete = () => {
			if (inInput()) return true;
			this.deleteSelected();
			return false;
		};
		this.scope.register([], "Delete", onDelete);
		this.scope.register([], "Backspace", onDelete);
		this.scope.register(["Mod"], "z", () => {
			if (inInput()) return true;
			this.undo();
			return false;
		});
		this.scope.register(["Mod"], "Enter", () => {
			this.save();
			return false;
		});
	}

	// ── image & canvas sizing ─────────────────────────────────────────────────

	private async loadImage(): Promise<void> {
		const url = URL.createObjectURL(new Blob([this.opts.imageData]));
		try {
			const img = new Image();
			await new Promise<void>((resolve, reject) => {
				img.onload = () => resolve();
				img.onerror = () => reject(new Error("unsupported or broken image"));
				img.src = url;
			});
			this.img = img;
		} finally {
			URL.revokeObjectURL(url);
		}
		this.ctx = this.canvas.getContext("2d");
		this.fitCanvas();
		this.resizeObserver = new ResizeObserver(() => this.fitCanvas());
		this.resizeObserver.observe(this.stage);
		this.attachPointerEvents();
	}

	private fitCanvas(): void {
		const img = this.img;
		if (!img || !this.ctx) return;
		const availW = Math.max(200, this.stage.clientWidth - 2);
		const availH = Math.max(200, this.stage.clientHeight - 2);
		const scale = Math.min(availW / img.naturalWidth, availH / img.naturalHeight);
		this.displayW = Math.round(img.naturalWidth * scale);
		this.displayH = Math.round(img.naturalHeight * scale);
		const dpr = window.devicePixelRatio || 1;
		this.canvas.width = Math.round(this.displayW * dpr);
		this.canvas.height = Math.round(this.displayH * dpr);
		this.canvas.setCssProps({ width: `${this.displayW}px`, height: `${this.displayH}px` });
		this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		this.render();
	}

	// ── pointer interaction ───────────────────────────────────────────────────

	private toRel(e: PointerEvent): { x: number; y: number } {
		const r = this.canvas.getBoundingClientRect();
		return {
			x: clamp((e.clientX - r.left) / this.displayW, 0, 1),
			y: clamp((e.clientY - r.top) / this.displayH, 0, 1),
		};
	}

	private attachPointerEvents(): void {
		const c = this.canvas;

		c.addEventListener("pointerdown", (e) => {
			if (e.button !== 0) return;
			e.preventDefault();
			c.setPointerCapture(e.pointerId);
			const { x, y } = this.toRel(e);

			if (this.selected !== null) {
				const handle = this.hitHandle(x, y, this.selected);
				if (handle) {
					this.interaction = {
						kind: "resize", idx: this.selected, handle, mx: x, my: y,
						orig: { ...this.masks[this.selected]! }, pushed: false,
					};
					return;
				}
			}
			const hit = this.hitMask(x, y);
			if (hit !== null) {
				this.select(hit);
				this.interaction = { kind: "move", idx: hit, mx: x, my: y, orig: { ...this.masks[hit]! }, pushed: false };
				return;
			}
			this.select(null);
			this.interaction = { kind: "draw", x0: x, y0: y, x1: x, y1: y };
		});

		c.addEventListener("pointermove", (e) => {
			const { x, y } = this.toRel(e);
			const it = this.interaction;
			if (!it) {
				this.updateHover(x, y);
				return;
			}
			if (it.kind === "draw") {
				it.x1 = x;
				it.y1 = y;
			} else {
				if (!it.pushed) {
					this.pushHistory();
					it.pushed = true;
				}
				if (it.kind === "move") {
					const m = this.masks[it.idx]!;
					m.x = clamp(it.orig.x + (x - it.mx), 0, 1 - m.width);
					m.y = clamp(it.orig.y + (y - it.my), 0, 1 - m.height);
				} else {
					this.applyResize(it, x, y);
				}
			}
			this.render();
		});

		const finish = (e: PointerEvent) => {
			const it = this.interaction;
			this.interaction = null;
			if (c.hasPointerCapture(e.pointerId)) c.releasePointerCapture(e.pointerId);
			if (it?.kind !== "draw") {
				this.render();
				return;
			}
			const x = Math.min(it.x0, it.x1);
			const y = Math.min(it.y0, it.y1);
			const w = Math.abs(it.x1 - it.x0);
			const h = Math.abs(it.y1 - it.y0);
			if (w * this.displayW >= MIN_MASK_PX && h * this.displayH >= MIN_MASK_PX) {
				this.pushHistory();
				this.masks.push({ id: this.nextId++, x, y, width: w, height: h, label: "" });
				this.refreshList();
				this.select(this.masks.length - 1);
			}
			this.render();
		};
		c.addEventListener("pointerup", finish);
		c.addEventListener("pointercancel", finish);
		c.addEventListener("pointerleave", () => {
			if (!this.interaction && this.hovered !== null) {
				this.hovered = null;
				this.render();
			}
		});
	}

	private updateHover(x: number, y: number): void {
		let cursor = "crosshair";
		if (this.selected !== null) {
			const h = this.hitHandle(x, y, this.selected);
			if (h) cursor = HANDLE_CURSORS[h];
		}
		const hit = this.hitMask(x, y);
		if (cursor === "crosshair" && hit !== null) cursor = "move";
		this.canvas.setCssProps({ cursor });
		if (hit !== this.hovered) {
			this.hovered = hit;
			this.render();
		}
	}

	private hitMask(x: number, y: number): number | null {
		for (let i = this.masks.length - 1; i >= 0; i--) {
			const m = this.masks[i]!;
			if (x >= m.x && x <= m.x + m.width && y >= m.y && y <= m.y + m.height) return i;
		}
		return null;
	}

	private handlePoints(m: OcclusionMask): [HandleId, number, number][] {
		const { x, y, width: w, height: h } = m;
		return [
			["nw", x, y], ["n", x + w / 2, y], ["ne", x + w, y], ["e", x + w, y + h / 2],
			["se", x + w, y + h], ["s", x + w / 2, y + h], ["sw", x, y + h], ["w", x, y + h / 2],
		];
	}

	private hitHandle(x: number, y: number, idx: number): HandleId | null {
		const tx = (HANDLE_SIZE + 4) / this.displayW;
		const ty = (HANDLE_SIZE + 4) / this.displayH;
		for (const [id, hx, hy] of this.handlePoints(this.masks[idx]!)) {
			if (Math.abs(x - hx) <= tx && Math.abs(y - hy) <= ty) return id;
		}
		return null;
	}

	private applyResize(it: Extract<Interaction, { kind: "resize" }>, x: number, y: number): void {
		const minW = MIN_MASK_PX / this.displayW;
		const minH = MIN_MASK_PX / this.displayH;
		const o = it.orig;
		let left = o.x, top = o.y, right = o.x + o.width, bottom = o.y + o.height;
		const dx = x - it.mx, dy = y - it.my;
		if (it.handle.includes("w")) left = clamp(o.x + dx, 0, right - minW);
		if (it.handle.includes("e")) right = clamp(o.x + o.width + dx, left + minW, 1);
		if (it.handle.includes("n")) top = clamp(o.y + dy, 0, bottom - minH);
		if (it.handle.includes("s")) bottom = clamp(o.y + o.height + dy, top + minH, 1);
		const m = this.masks[it.idx]!;
		m.x = left;
		m.y = top;
		m.width = right - left;
		m.height = bottom - top;
	}

	// ── state changes ─────────────────────────────────────────────────────────

	private pushHistory(): void {
		this.history.push(this.masks.map((m) => ({ ...m })));
		if (this.history.length > 100) this.history.shift();
		this.undoBtn.disabled = false;
	}

	private undo(): void {
		const prev = this.history.pop();
		if (!prev) return;
		this.masks = prev;
		this.selected = null;
		this.refreshList();
		this.render();
	}

	private select(idx: number | null): void {
		this.selected = idx;
		this.rowEls.forEach((row, i) => row.toggleClass("is-selected", i === idx));
		if (idx !== null) this.rowEls[idx]?.scrollIntoView({ block: "nearest" });
		this.render();
	}

	private deleteMask(idx: number): void {
		this.pushHistory();
		this.masks.splice(idx, 1);
		this.selected = null;
		this.refreshList();
		this.render();
	}

	private deleteSelected(): void {
		if (this.selected !== null) this.deleteMask(this.selected);
	}

	private save(): void {
		if (this.opts.isNew && this.masks.length === 0) {
			new Notice("Drag on the image to cover at least one part first.");
			return;
		}
		this.opts.onSave({
			header: this.header.trim(),
			mode: this.mode,
			masks: this.masks.map((m) => ({ ...m, label: m.label.trim() })),
		});
		this.close();
	}

	// ── card list ─────────────────────────────────────────────────────────────

	private refreshList(): void {
		const n = this.masks.length;
		this.countEl.setText(String(n));
		this.saveBtn.setText(
			this.opts.isNew ? (n > 0 ? `Create ${n} ${n === 1 ? "card" : "cards"}` : "Create cards") : "Save"
		);
		this.undoBtn.disabled = this.history.length === 0;
		this.listEl.empty();
		this.rowEls = [];

		if (n === 0) {
			const empty = this.listEl.createDiv({ cls: "aio-empty" });
			setIcon(empty.createDiv({ cls: "aio-empty-icon" }), "square-dashed-mouse-pointer");
			empty.createDiv({ text: "Drag on the image to cover a part you want to be quizzed on." });
			empty.createDiv({ cls: "aio-empty-sub", text: "Each box becomes one Anki card." });
			return;
		}

		this.masks.forEach((m, i) => {
			const row = this.listEl.createDiv({ cls: "aio-row" });
			row.toggleClass("is-selected", i === this.selected);
			row.createSpan({ cls: "aio-badge", text: String(m.id) });
			const input = row.createEl("input", {
				type: "text",
				cls: "aio-label",
				attr: { placeholder: "Answer (optional)" },
			});
			input.value = m.label;
			input.addEventListener("focus", () => this.select(i));
			input.addEventListener("input", () => (m.label = input.value));
			input.addEventListener("keydown", (e) => {
				if (e.key === "Enter" && !e.metaKey && !e.ctrlKey) {
					e.preventDefault();
					(this.rowEls[i + 1]?.querySelector("input") ?? input).focus();
				}
			});
			const del = row.createEl("button", { cls: "clickable-icon aio-row-delete" });
			setIcon(del, "x");
			setTooltip(del, "Remove this mask");
			del.addEventListener("click", () => this.deleteMask(i));
			row.addEventListener("mousedown", (e) => {
				if (e.target === row) this.select(i);
			});
			this.rowEls.push(row);
		});
	}

	// ── drawing ───────────────────────────────────────────────────────────────

	private render(): void {
		const img = this.img;
		const c = this.ctx;
		if (!img || !c) return;
		const W = this.displayW, H = this.displayH;
		const { accent, onAccent, font } = this.colors;

		c.clearRect(0, 0, W, H);
		c.drawImage(img, 0, 0, W, H);

		this.masks.forEach((m, i) => {
			const px = m.x * W, py = m.y * H, pw = m.width * W, ph = m.height * H;
			const sel = i === this.selected;
			const hov = i === this.hovered;

			c.save();
			c.globalAlpha = sel ? 0.55 : hov ? 0.45 : 0.35;
			c.fillStyle = accent;
			c.fillRect(px, py, pw, ph);
			c.restore();

			c.strokeStyle = accent;
			c.lineWidth = sel ? 2.5 : 1.5;
			c.strokeRect(px + 0.5, py + 0.5, pw - 1, ph - 1);

			// number badge
			const r = Math.min(BADGE_RADIUS, pw / 2 - 2, ph / 2 - 2);
			if (r >= 6) {
				const cx = px + r + 4, cy = py + r + 4;
				c.beginPath();
				c.arc(cx, cy, r, 0, Math.PI * 2);
				c.fillStyle = accent;
				c.fill();
				c.fillStyle = onAccent;
				c.font = `600 ${Math.round(r * 1.1)}px ${font}`;
				c.textAlign = "center";
				c.textBaseline = "middle";
				c.fillText(String(m.id), cx, cy + 0.5);
			}

			if (sel) {
				for (const [, hx, hy] of this.handlePoints(m)) {
					const x = hx * W - HANDLE_SIZE / 2, y = hy * H - HANDLE_SIZE / 2;
					c.fillStyle = "#ffffff";
					c.fillRect(x, y, HANDLE_SIZE, HANDLE_SIZE);
					c.strokeStyle = accent;
					c.lineWidth = 1.5;
					c.strokeRect(x, y, HANDLE_SIZE, HANDLE_SIZE);
				}
			}
		});

		const it = this.interaction;
		if (it?.kind === "draw") {
			const x = Math.min(it.x0, it.x1) * W, y = Math.min(it.y0, it.y1) * H;
			const w = Math.abs(it.x1 - it.x0) * W, h = Math.abs(it.y1 - it.y0) * H;
			c.save();
			c.globalAlpha = 0.25;
			c.fillStyle = accent;
			c.fillRect(x, y, w, h);
			c.restore();
			c.setLineDash([6, 4]);
			c.strokeStyle = accent;
			c.lineWidth = 1.5;
			c.strokeRect(x, y, w, h);
			c.setLineDash([]);
		}
	}
}
