import { MarkdownPostProcessorContext, Notice, Plugin, TAbstractFile, TFile } from "obsidian";
import {
	DEFAULT_SETTINGS,
	type PluginSettings,
	type SyncState,
	normalizeSyncState,
} from "./settings";
import { AnkiSyncSettingTab } from "./AnkiSyncSettingTab";
import { SyncModal } from "./SyncModal";
import {
	runCleanupDeletedMarkdownPath,
	runFullSync,
	runIncrementalFileSync,
	type SyncEvent,
	type SyncProgress,
	type SyncResult,
} from "./syncEngine";
import {
	newOcclusionBlockTemplate,
	parseOcclusionSource,
	serializeOcclusionBlock,
	type OcclusionMask,
	type OcclusionMode,
} from "./imageOcclusionParser";
import { ImageOcclusionModal } from "./imageOcclusionEditor";
import { resolveImagePath } from "./parser";
import { indexImageFiles } from "./vaultScanner";
import { parseExcludedFolders } from "./settings";

export type LogLevel = "info" | "warn" | "error";

export default class AnkiSyncPlugin extends Plugin {
	/** Ignore vault file events until this time (epoch ms) so startup indexing does not trigger a sync. */
	private vaultDrivenSyncAllowedAfter = 0;

	settings: PluginSettings;
	syncState: SyncState;
	private backgroundSyncTimer: number | null = null;
	private statusHideTimer: number | null = null;
	private statusWidgetEl: HTMLDivElement | null = null;
	private statusFillEl: HTMLDivElement | null = null;
	private statusTextEl: HTMLSpanElement | null = null;
	private syncInProgress = false;
	private syncQueued = false;
	private activeSync: Promise<void> | null = null;
	/** Paths removed from the vault pending Anki cleanup (incremental / rename / delete). */
	private pendingDeletedMarkdownPaths = new Set<string>();
	/** Latest file reference per path to sync incrementally after debounce. */
	private pendingIncrementalFiles = new Map<string, TFile>();

	async onload() {
		await this.loadSettings();

		// Vault listeners often fire many times while Obsidian loads; defer background sync until things settle.
		this.vaultDrivenSyncAllowedAfter = Date.now() + 12_000;

		this.addRibbonIcon("sync", "Sync to Anki (background)", () =>
			this.scheduleBackgroundSync("manual ribbon click", 0, true)
		);
		this.addCommand({
			id: "sync-to-anki",
			name: "Sync to Anki",
			callback: () => this.scheduleBackgroundSync("manual command", 0, true),
		});
		this.addCommand({
			id: "sync-to-anki-background",
			name: "Sync to Anki in background",
			callback: () => this.scheduleBackgroundSync("manual command", 0),
		});
		this.addCommand({
			id: "open-sync-view",
			name: "Open sync view",
			callback: () => this.openSyncModal(),
		});
		this.addCommand({
			id: "insert-image-occlusion",
			name: "Insert image occlusion block",
			editorCallback: (editor) => {
				editor.replaceSelection(newOcclusionBlockTemplate());
			},
		});
		this.addSettingTab(new AnkiSyncSettingTab(this.app, this));
		this.setupStatusWidget();
		this.registerMarkdownCodeBlockProcessor(
			"anki-occlusion",
			(source, el, ctx) => void this.renderOcclusionBlock(source, el, ctx)
		);

		// Right-click on an image embed → "Make into occlusion card"
		this.registerEvent(
			this.app.workspace.on("editor-menu", (menu, editor) => {
				const cursor = editor.getCursor();
				const line   = editor.getLine(cursor.line);
				const m =
					line.match(/!\[\[([^\]|]+\.(png|jpg|jpeg|gif|webp|svg))(?:\|[^\]]*)?\]\]/i) ??
					line.match(/!\[[^\]]*\]\(([^)]+\.(png|jpg|jpeg|gif|webp|svg))\)/i);
				if (!m) return;
				const imgRef = m[1]!;
				menu.addItem((item) => {
					item
						.setTitle("Make into occlusion card")
						.setIcon("layers")
						.onClick(() => {
							const blockTemplate = "\n" + newOcclusionBlockTemplate(imgRef);
							editor.replaceRange(blockTemplate, { line: cursor.line, ch: line.length });
						});
				});
			})
		);

		this.registerEvent(
			this.app.vault.on("modify", (file) => this.onVaultFileChanged(file, "file modified"))
		);
		this.registerEvent(
			this.app.vault.on("create", (file) => this.onVaultFileChanged(file, "file created"))
		);
		this.registerEvent(
			this.app.vault.on("delete", (file) => this.onVaultFileDeleted(file, "file deleted"))
		);
		this.registerEvent(
			this.app.vault.on("rename", (file, oldPath) => this.onVaultFileRenamed(file, oldPath))
		);
	}

	// ── image occlusion code block processor ─────────────────────────────────

	private async renderOcclusionBlock(
		source: string,
		el: HTMLElement,
		ctx: MarkdownPostProcessorContext
	): Promise<void> {
		el.addClass("anki-occlusion-block");

		const block = parseOcclusionSource(source, ctx.sourcePath);
		if (!block) {
			el.createEl("p", { text: "Anki occlusion: missing required 'image' key.", cls: "anki-occlusion-error" });
			return;
		}

		const excludedFolders = parseExcludedFolders(this.settings.excludedFolderNames);
		const imageIndex      = indexImageFiles(this.app.vault, this.settings.vaultRootSubpath, excludedFolders);
		const imageFile       = resolveImagePath(block.image, {
			vault:                this.app.vault,
			metadataCache:        this.app.metadataCache,
			sourcePath:           ctx.sourcePath,
			imageIndex,
			attachmentsFolderName: this.settings.attachmentsFolderName,
		});

		if (!imageFile) {
			el.createEl("p", {
				text: `Anki occlusion: image not found: "${block.image}"`,
				cls: "anki-occlusion-error",
			});
			return;
		}

		// ── render preview ────────────────────────────────────────────────────
		let imageData: ArrayBuffer;
		try {
			imageData = await this.app.vault.readBinary(imageFile);
		} catch {
			el.createEl("p", { text: "Anki occlusion: could not read image file.", cls: "anki-occlusion-error" });
			return;
		}

		const wrap = el.createDiv({ cls: "anki-occlusion-preview-wrap" });

		// Build a preview: image with SVG mask overlays using relative % coords
		const blob       = new Blob([imageData]);
		const objectUrl  = URL.createObjectURL(blob);
		const container  = wrap.createDiv({ cls: "anki-occlusion-preview-container" });
		const imgEl      = container.createEl("img", { cls: "anki-occlusion-preview-img" });
		imgEl.src = objectUrl;
		imgEl.onload = () => URL.revokeObjectURL(objectUrl);

		if (block.masks.length > 0) {
			const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
			svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
			svg.classList.add("anki-occlusion-preview-svg");
			for (const m of block.masks) {
				const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
				rect.setAttribute("x",      `${(m.x * 100).toFixed(2)}%`);
				rect.setAttribute("y",      `${(m.y * 100).toFixed(2)}%`);
				rect.setAttribute("width",  `${(m.width  * 100).toFixed(2)}%`);
				rect.setAttribute("height", `${(m.height * 100).toFixed(2)}%`);
				rect.setAttribute("fill",   "#505050");
				rect.setAttribute("stroke", "#333");
				rect.setAttribute("stroke-width", "1");
				svg.appendChild(rect);
			}
			container.appendChild(svg);
		}

		// Info line
		const maskCount = block.masks.length;
		wrap.createEl("p", {
			text: `${maskCount === 0 ? "No masks yet" : `${maskCount} mask${maskCount !== 1 ? "s" : ""}`}${block.header ? ` — ${block.header}` : ""}`,
			cls: "anki-occlusion-preview-info",
		});

		// Edit button
		const editBtn = wrap.createEl("button", { text: "Edit occlusions", cls: "anki-occlusion-edit-btn" });
		editBtn.addEventListener("click", () => {
			// Capture the raw source text at click time for exact string matching on save
			const capturedSource = source;
			new ImageOcclusionModal(
				this.app,
				imageData,
				imageFile.name,
				block.masks,
				block.header,
				block.mode,
				(newHeader: string, newMasks: OcclusionMask[], newMode: OcclusionMode) => {
					const newSource = serializeOcclusionBlock({
						id: block.id,
						mode: newMode,
						image: block.image,
						header: newHeader,
						masks: newMasks,
					});
					const srcFile   = this.app.vault.getAbstractFileByPath(ctx.sourcePath);
					if (!(srcFile instanceof TFile)) {
						new Notice("Anki occlusion: cannot find source file to save.");
						return;
					}
					this.app.vault.process(srcFile, (content) => {
						const oldFence = "```anki-occlusion\n" + capturedSource + "\n```";
						const newFence = "```anki-occlusion\n" + newSource + "\n```";
						// Function replacers: a `$` in a label must not be read as a replacement pattern.
						if (content.includes(oldFence)) return content.replace(oldFence, () => newFence);
						// CRLF fallback
						const oldFenceCR = oldFence.replace(/\n/g, "\r\n");
						if (content.includes(oldFenceCR))
							return content.replace(oldFenceCR, () => newFence.replace(/\n/g, "\r\n"));
						new Notice("Anki occlusion: could not locate block — please edit manually.");
						return content;
					}).catch((e: unknown) => {
						new Notice(`Anki occlusion: save failed — ${e instanceof Error ? e.message : String(e)}`);
					});
				}
			).open();
		});
	}

	onunload() {
		if (this.backgroundSyncTimer != null) {
			window.clearTimeout(this.backgroundSyncTimer);
			this.backgroundSyncTimer = null;
		}
		if (this.statusHideTimer != null) {
			window.clearTimeout(this.statusHideTimer);
			this.statusHideTimer = null;
		}
	}

	async loadSettings() {
		const raw = (await this.loadData()) as unknown;
		const source = (raw ?? {}) as
			| (Partial<PluginSettings> & { settings?: Partial<PluginSettings>; syncState?: unknown })
			| null;
		const loadedSettings = source?.settings ?? source ?? {};
		this.settings = { ...DEFAULT_SETTINGS, ...loadedSettings };
		this.syncState = normalizeSyncState(source?.syncState);
	}

	async saveSettings() {
		await this.saveData({ settings: this.settings, syncState: this.syncState });
	}

	openSyncModal() {
		new SyncModal(this.app, this).open();
	}

	async runFullSync(
		onLog: (level: LogLevel, message: string) => void,
		onProgress?: (progress: SyncProgress) => void
	): Promise<void> {
		if (this.syncInProgress) {
			this.syncQueued = true;
			onLog("info", "A sync is already running. Queued another pass.");
			await this.activeSync;
			return;
		}

		this.activeSync = this.runSyncLoop(onLog, onProgress);
		await this.activeSync;
	}

	private async runSyncLoop(
		onLog: (level: LogLevel, message: string) => void,
		onProgress?: (progress: SyncProgress) => void
	): Promise<void> {
		// Drop pending background triggers before a fresh run starts.
		if (this.backgroundSyncTimer != null) {
			window.clearTimeout(this.backgroundSyncTimer);
			this.backgroundSyncTimer = null;
		}
		this.pendingDeletedMarkdownPaths.clear();
		this.pendingIncrementalFiles.clear();
		this.syncInProgress = true;
		this.setStatusRunning(0, 1, "Starting sync...");
		let hadError = false;
		try {
			do {
				this.syncQueued = false;
				const result = await runFullSync(
					this.settings,
					this.app,
					this.syncState,
					(ev) => {
						if (ev.level === "error") hadError = true;
						onLog(ev.level, ev.message);
					},
					(progress) => {
						this.setStatusRunning(
							progress.processedFiles,
							Math.max(progress.totalFiles, 1),
							progress.totalFiles > 0
								? `Syncing ${progress.processedFiles}/${progress.totalFiles}`
								: "No markdown files"
						);
						onProgress?.(progress);
					}
				);
				this.syncState = result.nextState;
				await this.saveSettings();
			} while (this.syncQueued);
			if (hadError) this.setStatusError("Sync finished with errors");
			else this.setStatusDone("Sync complete");
		} finally {
			this.syncInProgress = false;
			this.activeSync = null;
			if (
				this.settings.enableBackgroundSync &&
				(this.pendingDeletedMarkdownPaths.size > 0 || this.pendingIncrementalFiles.size > 0)
			) {
				this.scheduleVaultIncrementalSync(0);
			}
		}
	}

	private onVaultFileChanged(file: TAbstractFile, _reason: string): void {
		if (!this.settings.enableBackgroundSync) return;
		if (!(file instanceof TFile)) return;
		if (file.extension.toLowerCase() !== "md") return;
		if (Date.now() < this.vaultDrivenSyncAllowedAfter) return;
		this.pendingIncrementalFiles.set(file.path, file);
		if (this.syncInProgress) return;
		this.scheduleVaultIncrementalSync();
	}

	private onVaultFileDeleted(file: TAbstractFile, _reason: string): void {
		if (!this.settings.enableBackgroundSync) return;
		if (!(file instanceof TFile)) return;
		if (file.extension.toLowerCase() !== "md") return;
		if (Date.now() < this.vaultDrivenSyncAllowedAfter) return;
		this.pendingDeletedMarkdownPaths.add(file.path);
		this.pendingIncrementalFiles.delete(file.path);
		if (this.syncInProgress) return;
		this.scheduleVaultIncrementalSync();
	}

	private onVaultFileRenamed(file: TAbstractFile, oldPath: string): void {
		if (!this.settings.enableBackgroundSync) return;
		if (Date.now() < this.vaultDrivenSyncAllowedAfter) return;
		const opOld = oldPath.toLowerCase().endsWith(".md");
		const newFile = file instanceof TFile ? file : null;
		const opNew = newFile != null && newFile.extension.toLowerCase() === "md";
		if (opOld) {
			this.pendingDeletedMarkdownPaths.add(oldPath);
			this.pendingIncrementalFiles.delete(oldPath);
		}
		if (opNew) {
			this.pendingIncrementalFiles.set(newFile.path, newFile);
		}
		if (!opOld && !opNew) return;
		if (this.syncInProgress) return;
		this.scheduleVaultIncrementalSync();
	}

	/** Debounced incremental sync (single-file) for vault-driven events. */
	private scheduleVaultIncrementalSync(delayMs = 1500): void {
		if (this.backgroundSyncTimer != null) {
			window.clearTimeout(this.backgroundSyncTimer);
		}
		this.setStatusQueued("Sync queued...");
		this.backgroundSyncTimer = window.setTimeout(() => {
			this.backgroundSyncTimer = null;
			void this.runVaultIncrementalBatch().catch((error: unknown) => {
				const message = error instanceof Error ? error.message : String(error);
				this.setStatusError("Sync failed");
				console.error(`[anki-note-sync][background] incremental: ${message}`);
			});
		}, delayMs);
	}

	private async runVaultIncrementalBatch(): Promise<void> {
		const deletePaths = [...this.pendingDeletedMarkdownPaths];
		this.pendingDeletedMarkdownPaths.clear();
		const syncFiles = [...this.pendingIncrementalFiles.values()];
		this.pendingIncrementalFiles.clear();

		if (deletePaths.length === 0 && syncFiles.length === 0) return;

		this.syncInProgress = true;
		this.setStatusRunning(0, Math.max(deletePaths.length + syncFiles.length, 1), "Syncing…");
		let step = 0;
		const totalSteps = deletePaths.length + syncFiles.length;
		try {
			for (const p of deletePaths) {
				step++;
				this.setStatusRunning(step, Math.max(totalSteps, 1), `Removing deleted notes (${step}/${totalSteps})`);
				const result: SyncResult = await runCleanupDeletedMarkdownPath(
					this.settings,
					this.app,
					p,
					this.syncState,
					(ev: SyncEvent) => {
						if (ev.level === "error") {
							console.error(`[anki-note-sync][background] delete ${p}: ${ev.message}`);
						}
					}
				);
				this.syncState = result.nextState;
				await this.saveSettings();
			}
			for (const file of syncFiles) {
				step++;
				this.setStatusRunning(step, Math.max(totalSteps, 1), `Syncing ${file.path}`);
				const result: SyncResult = await runIncrementalFileSync(
					this.settings,
					this.app,
					file,
					this.syncState,
					(ev: SyncEvent) => {
						if (ev.level === "error") {
							console.error(`[anki-note-sync][background] ${file.path}: ${ev.message}`);
						}
					}
				);
				this.syncState = result.nextState;
				await this.saveSettings();
			}
			this.setStatusDone("Sync complete");
		} finally {
			this.syncInProgress = false;
			if (
				this.pendingDeletedMarkdownPaths.size > 0 ||
				this.pendingIncrementalFiles.size > 0
			) {
				this.scheduleVaultIncrementalSync(0);
			}
		}
	}

	private scheduleBackgroundSync(reason: string, delayMs = 1500, immediate = false): void {
		if (this.backgroundSyncTimer != null) {
			window.clearTimeout(this.backgroundSyncTimer);
		}
		if (!immediate) {
			this.setStatusQueued("Sync queued...");
		}
		this.backgroundSyncTimer = window.setTimeout(() => {
			this.backgroundSyncTimer = null;
			void this
				.runFullSync((level, message) => {
					if (level === "error") {
						console.error(`[anki-note-sync][background] ${reason}: ${message}`);
					}
				})
				.catch((error: unknown) => {
					const message = error instanceof Error ? error.message : String(error);
					this.setStatusError("Sync failed");
					console.error(`[anki-note-sync][background] ${reason}: ${message}`);
				});
		}, delayMs);
	}

	private setupStatusWidget(): void {
		const root = this.addStatusBarItem();
		root.empty();
		root.addClass("anki-note-sync-status-root");
		const widget = root.createDiv({ cls: "anki-note-sync-status-widget is-hidden" });
		const track = widget.createDiv({ cls: "anki-note-sync-status-track" });
		this.statusFillEl = track.createDiv({ cls: "anki-note-sync-status-fill" });
		this.statusTextEl = widget.createEl("span", {
			cls: "anki-note-sync-status-text",
			text: "Anki note-sync idle",
		});
		this.statusWidgetEl = widget;
	}

	private setStatusRunning(processedFiles: number, totalFiles: number, text: string): void {
		if (!this.statusWidgetEl || !this.statusFillEl || !this.statusTextEl) return;
		if (this.statusHideTimer != null) {
			window.clearTimeout(this.statusHideTimer);
			this.statusHideTimer = null;
		}
		const safeTotal = Math.max(totalFiles, 1);
		const ratio = Math.max(0, Math.min(1, processedFiles / safeTotal));
		this.statusFillEl.style.width = `${Math.round(ratio * 100)}%`;
		this.statusTextEl.setText(text);
		this.statusWidgetEl.removeClass("is-hidden");
		this.statusWidgetEl.removeClass("is-error");
	}

	private setStatusQueued(text: string): void {
		this.setStatusRunning(0, 1, text);
	}

	private setStatusDone(text: string): void {
		if (!this.statusWidgetEl || !this.statusFillEl || !this.statusTextEl) return;
		this.statusFillEl.setCssProps({ width: "100%" });
		this.statusTextEl.setText(text);
		this.statusWidgetEl.removeClass("is-error");
		this.statusWidgetEl.removeClass("is-hidden");
		if (this.statusHideTimer != null) window.clearTimeout(this.statusHideTimer);
		this.statusHideTimer = window.setTimeout(() => {
			this.statusWidgetEl?.addClass("is-hidden");
			this.statusHideTimer = null;
		}, 2500);
	}

	private setStatusError(text: string): void {
		if (!this.statusWidgetEl || !this.statusTextEl) return;
		this.statusWidgetEl.removeClass("is-hidden");
		this.statusWidgetEl.addClass("is-error");
		this.statusTextEl.setText(text);
	}
}
