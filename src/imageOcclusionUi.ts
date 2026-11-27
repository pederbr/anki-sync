/**
 * Everything the user sees of image occlusion inside Obsidian:
 *
 * - a floating "Occlude" button on any image in a note (reading view and live preview),
 * - "Occlude image" in the editor's right-click menu and the command palette
 *   (with an image picker when the cursor is not on an image),
 * - the rendered `anki-occlusion` block: the image with numbered masks, a caption,
 *   and hover actions to edit or hide the answers.
 *
 * Occluding an image replaces its `![[image]]` embed with an `anki-occlusion` block, so the
 * image stays where it was. "Remove occlusion" in the editor turns it back into a plain embed.
 */

import {
	type Editor,
	FuzzySuggestModal,
	type MarkdownPostProcessorContext,
	MarkdownView,
	Notice,
	type Plugin,
	TFile,
	setIcon,
	setTooltip,
} from "obsidian";
import type { PluginSettings } from "./settings";
import { parseExcludedFolders } from "./settings";
import { resolveImagePath } from "./parser";
import { indexImageFiles } from "./vaultScanner";
import {
	DEFAULT_OCCLUSION_MODE,
	newOcclusionBlockId,
	parseOcclusionSource,
	serializeOcclusionBlock,
	type OcclusionBlock,
} from "./imageOcclusionParser";
import { ImageOcclusionModal, type OcclusionEditorResult } from "./imageOcclusionEditor";

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif"]);
const WIKI_EMBED_RE = /!\[\[([^\]|]+?\.(?:png|jpe?g|gif|webp|svg|bmp|avif))(?:\|[^\]]*)?\]\]/i;
const MD_EMBED_RE = /!\[[^\]]*\]\(<?([^)>]+?\.(?:png|jpe?g|gif|webp|svg|bmp|avif))>?\)/i;

interface HostPlugin extends Plugin {
	settings: PluginSettings;
}

interface Range {
	from: number;
	to: number;
}

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function fenceText(source: string): string {
	return "```anki-occlusion\n" + source + "\n```";
}

/** First `![[ref]]` / `![](ref)` embed of `ref` in `text`. */
function findEmbed(text: string, ref: string): Range | null {
	const variants = [...new Set([ref, encodeURI(ref), ref.replace(/ /g, "%20")])].map(escapeRegExp);
	for (const v of variants) {
		const re = new RegExp(`!\\[\\[${v}(?:\\|[^\\]]*)?\\]\\]|!\\[[^\\]]*\\]\\(<?${v}>?\\)`);
		const m = re.exec(text);
		if (m) return { from: m.index, to: m.index + m[0].length };
	}
	return null;
}

/** The rendered block's source fence in `text` (LF or CRLF). */
function findFence(text: string, source: string): Range | null {
	for (const fence of [fenceText(source), fenceText(source).replace(/\n/g, "\r\n")]) {
		const i = text.indexOf(fence);
		if (i >= 0) return { from: i, to: i + fence.length };
	}
	return null;
}

/** Image embedded on the editor's cursor line, if any. */
function embedOnLine(line: string): string | null {
	const m = WIKI_EMBED_RE.exec(line) ?? MD_EMBED_RE.exec(line);
	if (!m) return null;
	const ref = m[1]!;
	try {
		return decodeURI(ref);
	} catch {
		return ref;
	}
}

class ImagePickerModal extends FuzzySuggestModal<TFile> {
	constructor(
		private readonly host: HostPlugin,
		private readonly onPick: (file: TFile) => void
	) {
		super(host.app);
		this.setPlaceholder("Choose an image to occlude");
	}

	getItems(): TFile[] {
		return this.host.app.vault
			.getFiles()
			.filter((f) => IMAGE_EXTENSIONS.has(f.extension.toLowerCase()))
			.sort((a, b) => b.stat.mtime - a.stat.mtime);
	}

	getItemText(file: TFile): string {
		return file.path;
	}

	onChooseItem(file: TFile): void {
		this.onPick(file);
	}
}

export class OcclusionUi {
	constructor(private readonly plugin: HostPlugin) {}

	private get app() {
		return this.plugin.app;
	}

	register(): void {
		const plugin = this.plugin;

		plugin.registerMarkdownCodeBlockProcessor("anki-occlusion", (source, el, ctx) => {
			void this.renderBlock(source, el, ctx);
		});

		plugin.addCommand({
			id: "occlude-image",
			name: "Occlude image",
			icon: "square-dashed-mouse-pointer",
			editorCallback: (editor, view) => {
				const file = view.file;
				if (!file) return;
				const ref = embedOnLine(editor.getLine(editor.getCursor().line));
				if (ref) {
					void this.occludeEmbed(file, ref);
					return;
				}
				new ImagePickerModal(plugin, (image) => void this.occludeNewImage(file, image, editor)).open();
			},
		});

		plugin.registerEvent(
			this.app.workspace.on("editor-menu", (menu, editor, info) => {
				const file = info.file;
				const ref = embedOnLine(editor.getLine(editor.getCursor().line));
				if (!file || !ref) return;
				menu.addItem((item) =>
					item
						.setTitle("Occlude image")
						.setIcon("square-dashed-mouse-pointer")
						.onClick(() => void this.occludeEmbed(file, ref))
				);
			})
		);

		this.installHoverButton();
	}

	// ── resolving images ──────────────────────────────────────────────────────

	private resolveImage(ref: string, sourcePath: string): TFile | null {
		const s = this.plugin.settings;
		const excluded = parseExcludedFolders(s.excludedFolderNames);
		return resolveImagePath(ref, {
			vault: this.app.vault,
			metadataCache: this.app.metadataCache,
			sourcePath,
			imageIndex: indexImageFiles(this.app.vault, s.vaultRootSubpath, excluded),
			attachmentsFolderName: s.attachmentsFolderName,
		});
	}

	// ── writing to the note ───────────────────────────────────────────────────

	/**
	 * Replace a range of the note (found by `locate` on the current text) with `replacement`.
	 * Goes through the open editor when there is one, so the change can be undone with Mod+Z.
	 */
	private async replaceInNote(
		file: TFile,
		locate: (text: string) => Range | null,
		replacement: (text: string, range: Range) => string
	): Promise<boolean> {
		const view = this.app.workspace
			.getLeavesOfType("markdown")
			.map((l) => l.view)
			.find((v): v is MarkdownView => v instanceof MarkdownView && v.file?.path === file.path);

		if (view) {
			const editor = view.editor;
			const text = editor.getValue();
			const range = locate(text);
			if (!range) return false;
			const cursorOffset = editor.posToOffset(editor.getCursor());
			const cursorWasInside = cursorOffset >= range.from && cursorOffset <= range.to;
			const rep = replacement(text, range);
			editor.replaceRange(rep, editor.offsetToPos(range.from), editor.offsetToPos(range.to));
			// Live preview shows a code block's source while the cursor is in it, so a cursor that was
			// on the replaced text (e.g. the image embed) is moved below the new block.
			if (cursorWasInside) OcclusionUi.moveCursorBelow(editor, range.from + rep.replace(/\n+$/, "").length);
			return true;
		}

		let found = false;
		await this.app.vault.process(file, (text) => {
			const range = locate(text);
			if (!range) return text;
			found = true;
			return text.slice(0, range.from) + replacement(text, range) + text.slice(range.to);
		});
		return found;
	}

	/** Put the cursor at the start of the line after `offset`, adding an empty line at the end if needed. */
	private static moveCursorBelow(editor: Editor, offset: number): void {
		const line = editor.offsetToPos(offset).line;
		if (line >= editor.lastLine()) {
			editor.replaceRange("\n", { line, ch: editor.getLine(line).length });
		}
		editor.setCursor({ line: line + 1, ch: 0 });
	}

	/** A fenced block must sit on its own lines. */
	private static onOwnLines(block: string, text: string, range: Range): string {
		const before = range.from > 0 && text[range.from - 1] !== "\n" ? "\n" : "";
		const after = range.to < text.length && text[range.to] !== "\n" ? "\n" : "";
		return before + block + after;
	}

	private static blockFor(image: string, r: OcclusionEditorResult, id = newOcclusionBlockId()): string {
		return fenceText(serializeOcclusionBlock({ id, image, header: r.header, mode: r.mode, masks: r.masks }));
	}

	// ── flows ─────────────────────────────────────────────────────────────────

	private async openEditor(
		image: TFile,
		opts: {
			block?: OcclusionBlock;
			onSave: (r: OcclusionEditorResult) => void;
			onRemove?: () => void;
		}
	): Promise<void> {
		let data: ArrayBuffer;
		try {
			data = await this.app.vault.readBinary(image);
		} catch {
			new Notice(`Could not read ${image.path}`);
			return;
		}
		new ImageOcclusionModal(this.app, {
			imageData: data,
			imageName: image.name,
			masks: opts.block?.masks ?? [],
			header: opts.block?.header ?? "",
			mode: opts.block?.mode ?? DEFAULT_OCCLUSION_MODE,
			isNew: opts.block == null,
			onSave: opts.onSave,
			onRemove: opts.onRemove,
		}).open();
	}

	/** Occlude an image that is already embedded in `note`: the embed becomes an occlusion block. */
	private async occludeEmbed(note: TFile, ref: string): Promise<void> {
		const image = this.resolveImage(ref, note.path);
		if (!image) {
			new Notice(`Image not found: ${ref}`);
			return;
		}
		await this.openEditor(image, {
			onSave: (r) => {
				void this.replaceInNote(
					note,
					(text) => findEmbed(text, ref),
					(text, range) => OcclusionUi.onOwnLines(OcclusionUi.blockFor(ref, r), text, range)
				).then((ok) => {
					if (!ok) new Notice("Could not find the image in the note any more; nothing was changed.");
				});
			},
		});
	}

	/** Occlude an image picked from the vault: the block is inserted at the cursor. */
	private async occludeNewImage(note: TFile, image: TFile, editor: Editor): Promise<void> {
		const ref = this.app.metadataCache.fileToLinktext(image, note.path, false);
		await this.openEditor(image, {
			onSave: (r) => {
				const cursor = editor.getCursor();
				const text = editor.getValue();
				const offset = editor.posToOffset(cursor);
				const block = OcclusionUi.onOwnLines(OcclusionUi.blockFor(ref, r), text, {
					from: offset,
					to: offset,
				});
				editor.replaceRange(block, cursor);
				OcclusionUi.moveCursorBelow(editor, offset + block.replace(/\n+$/, "").length);
			},
		});
	}

	// ── hover button on images ────────────────────────────────────────────────

	private installHoverButton(): void {
		const btn = document.body.createEl("button", { cls: "aio-hover-btn" });
		setIcon(btn.createSpan({ cls: "aio-hover-btn-icon" }), "square-dashed-mouse-pointer");
		btn.createSpan({ text: "Occlude" });
		setTooltip(btn, "Turn this image into Anki image occlusion cards");
		this.plugin.register(() => btn.remove());

		let target: HTMLElement | null = null;
		let hideTimer: number | null = null;

		const hide = () => {
			btn.removeClass("is-visible");
			target = null;
		};
		const scheduleHide = () => {
			if (hideTimer != null) window.clearTimeout(hideTimer);
			hideTimer = window.setTimeout(hide, 250);
		};
		const show = (embed: HTMLElement) => {
			if (hideTimer != null) window.clearTimeout(hideTimer);
			const img = embed.querySelector("img") ?? embed;
			const r = img.getBoundingClientRect();
			if (r.width < 80 || r.height < 40) return;
			target = embed;
			// Top-left: Obsidian puts its own image buttons (zoom, show source) in the top-right corner.
			btn.setCssProps({ top: `${r.top + 8}px`, left: `${r.left + 8}px` });
			btn.addClass("is-visible");
		};

		this.plugin.registerDomEvent(document, "mouseover", (e) => {
			const el = e.target instanceof HTMLElement ? e.target : null;
			if (!el) return;
			if (btn.contains(el)) {
				if (hideTimer != null) window.clearTimeout(hideTimer);
				return;
			}
			const embed = el.closest<HTMLElement>(".internal-embed.image-embed");
			if (embed && embed.getAttribute("src") && embed.closest(".markdown-source-view, .markdown-reading-view")) {
				show(embed);
			} else if (target) {
				scheduleHide();
			}
		});
		this.plugin.registerDomEvent(document, "scroll", hide, { capture: true });

		btn.addEventListener("mousedown", (e) => e.preventDefault());
		btn.addEventListener("click", (e) => {
			e.preventDefault();
			e.stopPropagation();
			const embed = target;
			hide();
			if (!embed) return;
			const ref = embed.getAttribute("src");
			const note = this.noteFor(embed);
			if (!ref || !note) return;
			void this.occludeEmbed(note, ref.split("|")[0]!.split("#")[0]!);
		});
	}

	/** The markdown file shown in the pane that contains `el`. */
	private noteFor(el: HTMLElement): TFile | null {
		for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
			const view = leaf.view;
			if (view instanceof MarkdownView && view.containerEl.contains(el)) return view.file;
		}
		return null;
	}

	// ── the rendered block ────────────────────────────────────────────────────

	private async renderBlock(source: string, el: HTMLElement, ctx: MarkdownPostProcessorContext): Promise<void> {
		el.addClass("aio-block");
		const block = parseOcclusionSource(source, ctx.sourcePath);
		if (!block) {
			this.renderError(el, "This occlusion block has no image.", "Add a line like: image: diagram.png");
			return;
		}
		const image = this.resolveImage(block.image, ctx.sourcePath);
		if (!image) {
			this.renderError(el, `Image not found: ${block.image}`, "Check the file name on the image line.");
			return;
		}

		// In live preview a click on a rendered code block puts the cursor inside it, which swaps the
		// image for its YAML source. Keep clicks on the image to ourselves; the "</>" button still
		// opens the source on purpose.
		el.addEventListener("mousedown", (e) => e.stopPropagation());
		el.addEventListener("click", (e) => e.stopPropagation());

		const figure = el.createDiv({ cls: "aio-figure" });
		const img = figure.createEl("img", { cls: "aio-img", attr: { alt: block.header || image.name } });
		img.src = this.app.vault.getResourcePath(image);

		for (const m of block.masks) {
			const mask = figure.createDiv({ cls: "aio-mask" });
			mask.setCssProps({
				left: `${m.x * 100}%`,
				top: `${m.y * 100}%`,
				width: `${m.width * 100}%`,
				height: `${m.height * 100}%`,
			});
			mask.createSpan({ cls: "aio-mask-num", text: String(m.id) });
			if (m.label) setTooltip(mask, m.label);
		}

		const actions = figure.createDiv({ cls: "aio-actions" });
		const toggle = actions.createEl("button", { cls: "aio-action clickable-icon" });
		const setToggle = () => {
			const hiding = figure.hasClass("is-hiding");
			setIcon(toggle, hiding ? "eye" : "eye-off");
			setTooltip(toggle, hiding ? "Show what is under the masks" : "Quiz yourself: hide what is under the masks");
		};
		setToggle();
		toggle.addEventListener("click", (e) => {
			e.preventDefault();
			e.stopPropagation();
			figure.toggleClass("is-hiding", !figure.hasClass("is-hiding"));
			setToggle();
		});

		const edit = actions.createEl("button", { cls: "aio-action aio-action-edit" });
		setIcon(edit.createSpan(), "pencil");
		edit.createSpan({ text: "Edit" });
		edit.addEventListener("click", (e) => {
			e.preventDefault();
			e.stopPropagation();
			void this.editBlock(block, source, ctx.sourcePath, image);
		});

		const caption = el.createDiv({ cls: "aio-caption" });
		setIcon(caption.createSpan({ cls: "aio-caption-icon" }), "square-dashed-mouse-pointer");
		const n = block.masks.length;
		caption.createSpan({ cls: "aio-caption-count", text: n === 0 ? "No masks yet" : `${n} ${n === 1 ? "card" : "cards"}` });
		if (block.header) caption.createSpan({ cls: "aio-caption-header", text: block.header });
		caption.createSpan({
			cls: "aio-caption-mode",
			text: block.mode === "hide-all" ? "Hide all, guess one" : "Hide one, guess one",
		});
	}

	private renderError(el: HTMLElement, message: string, hint: string): void {
		const box = el.createDiv({ cls: "aio-error" });
		setIcon(box.createSpan({ cls: "aio-error-icon" }), "image-off");
		const text = box.createDiv();
		text.createDiv({ cls: "aio-error-title", text: message });
		text.createDiv({ cls: "aio-error-hint", text: hint });
	}

	private async editBlock(block: OcclusionBlock, source: string, notePath: string, image: TFile): Promise<void> {
		const note = this.app.vault.getAbstractFileByPath(notePath);
		if (!(note instanceof TFile)) return;
		const notFound = () => new Notice("The block changed since it was shown; reopen the note and try again.");

		await this.openEditor(image, {
			block,
			onSave: (r) => {
				const id = block.id || newOcclusionBlockId();
				void this.replaceInNote(
					note,
					(text) => findFence(text, source),
					() => OcclusionUi.blockFor(block.image, r, id)
				).then((ok) => ok || notFound());
			},
			onRemove: () => {
				void this.replaceInNote(
					note,
					(text) => findFence(text, source),
					() => `![[${block.image}]]`
				).then((ok) => ok || notFound());
			},
		});
	}
}
