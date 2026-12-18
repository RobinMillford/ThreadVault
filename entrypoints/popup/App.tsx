import React, { useEffect, useMemo, useRef, useState } from 'react';
import { importConversationsFromFile } from '../../src/adapters';
import {
  collectUsedAssetIdsFromMessages,
  selectMessagesForBranchScope,
} from '../../src/core/branches/branch-builder';
import type { Conversation, Message } from '../../src/core/models/conversation';
import type { ExportJob } from '../../src/core/models/job';
import { blocksToPlainText } from '../../src/core/normalization/markdown-parser';
import {
  DEFAULT_EXPORT_SETTINGS,
  type ExportFormat,
  type ExportSettings,
  type ImageQuality,
  type PdfOrientation,
  type PdfPageSize,
  type PdfTemplate,
} from '../../src/core/models/settings';
import type {
  ExtensionMessage,
  ExtractResponse,
  JobControlResponse,
} from '../../src/services/messages';
import { exportToMarkdown } from '../../src/exporters/markdown/markdown-exporter';
import { deleteConversation, listConversations, saveConversation } from '../../src/storage/conversations';
import { deleteJobData, getJob, listJobs, loadSettings, saveSettings } from '../../src/storage/jobs';
import { getExtensionApi } from '../../src/utils/ext-api';

const TERMINAL_STAGES = new Set(['completed', 'failed', 'cancelled']);
const EXCLUDED_STORAGE_KEY = 'threadvault_excluded_msgs_v1';

function formatCaptureRouteLabel(route?: string): string {
  switch (route) {
    case 'chatgpt_api':
      return 'Full Session API';
    case 'chatgpt_dom':
      return 'DOM Scroll';
    case 'official_json':
      return 'Official Archive';
    case 'threadvault_json':
      return 'ThreadVault JSON';
    case 'html_import':
      return 'HTML Import';
    case 'markdown_import':
      return 'Markdown Import';
    default:
      return route ? route : 'Unknown';
  }
}

function loadExcludedMap(): Record<string, string[]> {
  try {
    const raw = window.localStorage.getItem(EXCLUDED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, string[]>;
    }
  } catch {
    // Ignore restricted storage contexts
  }
  return {};
}

function saveExcludedMap(next: Record<string, string[]>): void {
  try {
    window.localStorage.setItem(EXCLUDED_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore quota / restricted storage contexts
  }
}

function getMessagePreviewText(msg: Message, maxLen = 78): string {
  const plain = (blocksToPlainText(msg.blocks) || msg.rawText || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!plain) {
    if (msg.blocks.some((b) => b.type === 'image') || msg.attachments.length > 0) {
      return '[Image / Attachment]';
    }
    return '(Empty message)';
  }
  return plain.length > maxLen ? `${plain.slice(0, maxLen - 1)}…` : plain;
}

function getMessageImageCount(msg: Message): number {
  let count = 0;
  for (const block of msg.blocks) {
    if (block.type === 'image') count++;
  }
  return count;
}

function formatElapsed(createdAt: string, completedAt?: string): string {
  const start = new Date(createdAt).getTime();
  const end = completedAt ? new Date(completedAt).getTime() : Date.now();
  const secs = Math.max(0, Math.round((end - start) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  return `${mins}m ${secs % 60}s`;
}

function computeProgressPercent(job: ExportJob): number {
  if (job.stage === 'completed' || job.stage === 'ready') return 100;
  if (job.stage === 'queued') return 4;
  if (job.stage === 'assets') return 12;
  if (job.stage === 'rendering_pdf') {
    if (job.totalChunks > 0) {
      return 15 + Math.round((job.completedChunks.length / job.totalChunks) * 60);
    }
    if (job.messagesDiscovered > 0) {
      return 15 + Math.round((job.messagesProcessed / job.messagesDiscovered) * 60);
    }
    return 25;
  }
  if (job.stage === 'rendering_markdown') return 78;
  if (job.stage === 'rendering_html') return 83;
  if (job.stage === 'rendering_json') return 87;
  if (job.stage === 'verifying') return 91;
  if (job.stage === 'packaging_zip') return 95;
  if (job.stage === 'downloading') return 98;
  return 0;
}

export function App() {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [selectedConvId, setSelectedConvId] = useState<string>('');
  const [settings, setSettings] = useState<ExportSettings>(DEFAULT_EXPORT_SETTINGS);
  const [autoScroll, setAutoScroll] = useState<boolean>(true);
  const [activeJob, setActiveJob] = useState<ExportJob | null>(null);
  const [recentJobs, setRecentJobs] = useState<ExportJob[]>([]);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmEmptyExport, setConfirmEmptyExport] = useState<boolean>(false);
  const [copiedMd, setCopiedMd] = useState<boolean>(false);
  const [excludedByConvId, setExcludedByConvId] = useState<Record<string, string[]>>(() =>
    loadExcludedMap(),
  );
  const [showMessagePicker, setShowMessagePicker] = useState<boolean>(false);
  const [msgFilterQuery, setMsgFilterQuery] = useState<string>('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  const selectedConversation = useMemo(
    () => conversations.find((c) => c.id === selectedConvId) ?? conversations[0] ?? null,
    [conversations, selectedConvId],
  );

  const branchMessages = useMemo(
    () =>
      selectedConversation
        ? selectMessagesForBranchScope(selectedConversation, settings.advanced.branchScope)
        : [],
    [selectedConversation, settings.advanced.branchScope],
  );

  const excludedIdList = useMemo(() => {
    if (!selectedConversation) return [];
    const validIds = new Set(branchMessages.map((m) => m.id));
    return (excludedByConvId[selectedConversation.id] ?? []).filter((id) => validIds.has(id));
  }, [selectedConversation, branchMessages, excludedByConvId]);

  const excludedSet = useMemo(() => new Set(excludedIdList), [excludedIdList]);

  const selectedExportMessages = useMemo(
    () => branchMessages.filter((m) => !excludedSet.has(m.id)),
    [branchMessages, excludedSet],
  );

  const roleCounts = useMemo(() => {
    let totalUser = 0;
    let totalAssistant = 0;
    let totalOther = 0;
    let selectedUser = 0;
    let selectedAssistant = 0;
    let selectedOther = 0;

    for (const msg of branchMessages) {
      const isSelected = !excludedSet.has(msg.id);
      if (msg.role === 'user') {
        totalUser++;
        if (isSelected) selectedUser++;
      } else if (msg.role === 'assistant') {
        totalAssistant++;
        if (isSelected) selectedAssistant++;
      } else {
        totalOther++;
        if (isSelected) selectedOther++;
      }
    }

    return {
      totalUser,
      totalAssistant,
      totalOther,
      selectedUser,
      selectedAssistant,
      selectedOther,
    };
  }, [branchMessages, excludedSet]);

  const activeSelectionPreset = useMemo<'all' | 'assistant' | 'user' | 'none' | 'custom'>(() => {
    if (branchMessages.length === 0 || excludedIdList.length === 0) return 'all';
    if (selectedExportMessages.length === 0) return 'none';
    if (
      roleCounts.totalAssistant > 0 &&
      roleCounts.selectedAssistant === roleCounts.totalAssistant &&
      selectedExportMessages.length === roleCounts.totalAssistant
    ) {
      return 'assistant';
    }
    if (
      roleCounts.totalUser > 0 &&
      roleCounts.selectedUser === roleCounts.totalUser &&
      selectedExportMessages.length === roleCounts.totalUser
    ) {
      return 'user';
    }
    return 'custom';
  }, [branchMessages.length, excludedIdList.length, selectedExportMessages.length, roleCounts]);

  const filteredPickerMessages = useMemo(() => {
    const q = msgFilterQuery.trim().toLowerCase();
    return branchMessages
      .map((msg, idx) => ({ msg, idx }))
      .filter(({ msg, idx }) => {
        if (!q) return true;
        const preview = getMessagePreviewText(msg, 160).toLowerCase();
        const roleText = msg.role.toLowerCase();
        const numText = `#${idx + 1}`;
        return preview.includes(q) || roleText.includes(q) || numText.includes(q);
      });
  }, [branchMessages, msgFilterQuery]);

  function updateConversationExclusions(convId: string, nextExcludedIds: string[]) {
    setExcludedByConvId((prev) => {
      const next = { ...prev };
      if (nextExcludedIds.length === 0) {
        delete next[convId];
      } else {
        next[convId] = nextExcludedIds;
      }
      saveExcludedMap(next);
      return next;
    });
  }

  function applySelectionPreset(preset: 'all' | 'assistant' | 'user' | 'none') {
    if (!selectedConversation) return;
    if (preset === 'all') {
      updateConversationExclusions(selectedConversation.id, []);
    } else if (preset === 'assistant') {
      updateConversationExclusions(
        selectedConversation.id,
        branchMessages.filter((m) => m.role !== 'assistant').map((m) => m.id),
      );
    } else if (preset === 'user') {
      updateConversationExclusions(
        selectedConversation.id,
        branchMessages.filter((m) => m.role !== 'user').map((m) => m.id),
      );
    } else {
      updateConversationExclusions(
        selectedConversation.id,
        branchMessages.map((m) => m.id),
      );
    }
    setConfirmEmptyExport(false);
  }

  function toggleMessageIncluded(msgId: string) {
    if (!selectedConversation) return;
    const next = new Set(excludedIdList);
    if (next.has(msgId)) {
      next.delete(msgId);
    } else {
      next.add(msgId);
    }
    updateConversationExclusions(selectedConversation.id, Array.from(next));
    setConfirmEmptyExport(false);
  }

  function setVisibleMessagesIncluded(include: boolean) {
    if (!selectedConversation) return;
    const next = new Set(excludedIdList);
    for (const { msg } of filteredPickerMessages) {
      if (include) {
        next.delete(msg.id);
      } else {
        next.add(msg.id);
      }
    }
    updateConversationExclusions(selectedConversation.id, Array.from(next));
    setConfirmEmptyExport(false);
  }

  async function refreshState() {
    const [convs, jobs, savedSettings] = await Promise.all([
      listConversations(),
      listJobs(15),
      loadSettings(),
    ]);
    convs.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
    setConversations(convs);
    if (!selectedConvId && convs[0]) {
      setSelectedConvId(convs[0].id);
    }
    setRecentJobs(jobs);
    if (jobs[0]) {
      setActiveJob(jobs[0]);
    }
    setSettings(savedSettings);
  }

  useEffect(() => {
    void refreshState();
    getExtensionApi()
      ?.runtime.sendMessage({ type: 'BG_RECOVER_JOBS' } satisfies ExtensionMessage)
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!activeJob || TERMINAL_STAGES.has(activeJob.stage)) return;
    const timer = setInterval(async () => {
      const latest = await getJob(activeJob.id);
      if (latest) {
        setActiveJob(latest);
        if (TERMINAL_STAGES.has(latest.stage) || latest.stage === 'ready') {
          const allJobs = await listJobs(15);
          setRecentJobs(allJobs);
        }
      }
    }, 500);
    return () => clearInterval(timer);
  }, [activeJob]);

  function updateSettingsState(updater: (prev: ExportSettings) => ExportSettings) {
    setSettings((prev) => {
      const next = updater(prev);
      void saveSettings(next);
      return next;
    });
  }

  function toggleFormat(fmt: ExportFormat) {
    updateSettingsState((prev) => {
      const exists = prev.formats.includes(fmt);
      const nextFormats = exists
        ? prev.formats.filter((f) => f !== fmt)
        : [...prev.formats, fmt];
      return {
        ...prev,
        formats: nextFormats.length > 0 ? nextFormats : [fmt],
      };
    });
  }

  async function handleCaptureActiveTab() {
    setStatusError(null);
    setBusyAction('capture');
    try {
      const ext = getExtensionApi();
      if (!ext) throw new Error('Extension runtime API unavailable.');
      const res = (await ext.runtime.sendMessage({
        type: 'BG_EXTRACT_ACTIVE_TAB',
        autoScrollToLoad: autoScroll,
      } satisfies ExtensionMessage)) as ExtractResponse;
      if (!res?.ok || !res.conversation) {
        throw new Error(res?.error ?? 'Failed extracting active tab.');
      }
      await refreshState();
      setSelectedConvId(res.conversation.id);
      setConfirmEmptyExport(false);
      if (res.conversation.messages.length === 0) {
        setStatusError(
          'Captured 0 messages from the active tab. Make sure a conversation thread is open and loaded (try scrolling or refreshing the tab), or use Import Archive.',
        );
      }
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleImportFiles(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setStatusError(null);
    setBusyAction('import');
    try {
      const imported = await importConversationsFromFile(file);
      for (const conv of imported) {
        await saveConversation(conv);
      }
      await refreshState();
      if (imported[0]) {
        setSelectedConvId(imported[0].id);
      }
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  async function handleStartExport() {
    if (!selectedConversation) return;
    if (selectedExportMessages.length === 0 && !confirmEmptyExport) {
      setStatusError(
        selectedConversation.messages.length === 0
          ? 'Export blocked: this conversation has 0 messages. Confirm empty export below or import/capture a conversation with messages.'
          : 'Export blocked: 0 messages are selected. Select at least one message in Message Selection or confirm empty export.',
      );
      return;
    }
    setStatusError(null);
    setBusyAction('export');
    try {
      const effectiveSettings: ExportSettings = {
        ...settings,
        advanced: {
          ...settings.advanced,
          ...(excludedIdList.length > 0 ? { excludedMessageIds: excludedIdList } : {}),
          ...(selectedExportMessages.length === 0 && confirmEmptyExport
            ? { allowEmptyExport: true }
            : {}),
        },
      };
      const ext = getExtensionApi();
      if (!ext) throw new Error('Extension runtime API unavailable.');
      const res = (await ext.runtime.sendMessage({
        type: 'BG_START_EXPORT',
        conversationId: selectedConversation.id,
        settings: effectiveSettings,
      } satisfies ExtensionMessage)) as JobControlResponse;
      if (!res?.ok || !res.jobId) {
        throw new Error(res?.error ?? 'Could not start export job.');
      }
      const created = await getJob(res.jobId);
      if (created) setActiveJob(created);
      setRecentJobs(await listJobs(15));
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleCancelJob(jobId: string) {
    await getExtensionApi()?.runtime.sendMessage({
      type: 'BG_CANCEL_EXPORT',
      jobId,
    } satisfies ExtensionMessage);
    const updated = await getJob(jobId);
    if (updated) setActiveJob(updated);
  }

  async function handleResumeOrRetryJob(jobId: string) {
    setStatusError(null);
    const ext = getExtensionApi();
    if (!ext) return;
    const res = (await ext.runtime.sendMessage({
      type: 'BG_RESUME_EXPORT',
      jobId,
    } satisfies ExtensionMessage)) as JobControlResponse;
    if (!res?.ok) {
      setStatusError(res?.error ?? 'Failed resuming job.');
      return;
    }
    const updated = await getJob(jobId);
    if (updated) setActiveJob(updated);
  }

  async function handleDownloadJob(jobId: string) {
    setStatusError(null);
    const ext = getExtensionApi();
    if (!ext) return;
    const res = (await ext.runtime.sendMessage({
      type: 'BG_DOWNLOAD_JOB',
      jobId,
    } satisfies ExtensionMessage)) as JobControlResponse;
    if (!res?.ok) {
      setStatusError(res?.error ?? 'Failed starting download.');
    }
    const updated = await getJob(jobId);
    if (updated) setActiveJob(updated);
  }

  async function handleCopyMarkdown() {
    if (!selectedConversation || selectedExportMessages.length === 0) return;
    setStatusError(null);
    try {
      const effectiveSettings: ExportSettings = {
        ...settings,
        advanced: {
          ...settings.advanced,
          ...(excludedIdList.length > 0 ? { excludedMessageIds: excludedIdList } : {}),
        },
      };
      const { markdown } = exportToMarkdown(selectedConversation, effectiveSettings);
      await navigator.clipboard.writeText(markdown);
      setCopiedMd(true);
      window.setTimeout(() => setCopiedMd(false), 2000);
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Failed copying Markdown to clipboard.');
    }
  }

  async function handleDeleteConversation(convId: string) {
    setStatusError(null);
    await deleteConversation(convId);
    setExcludedByConvId((prev) => {
      if (!(convId in prev)) return prev;
      const next = { ...prev };
      delete next[convId];
      saveExcludedMap(next);
      return next;
    });
    if (selectedConvId === convId) {
      setSelectedConvId('');
    }
    await refreshState();
  }

  async function handleDeleteJob(jobId: string) {
    setStatusError(null);
    await deleteJobData(jobId);
    if (activeJob?.id === jobId) {
      setActiveJob(null);
    }
    setRecentJobs(await listJobs(15));
  }

  const isRunning = activeJob !== null && !TERMINAL_STAGES.has(activeJob.stage) && activeJob.stage !== 'ready';
  const selectedImageCount = useMemo(() => {
    if (!selectedConversation) return 0;
    const usedIds = collectUsedAssetIdsFromMessages(selectedExportMessages);
    return selectedConversation.assets.filter(
      (a) => a.kind === 'image' && (excludedIdList.length === 0 || usedIds.has(a.id)),
    ).length;
  }, [selectedConversation, selectedExportMessages, excludedIdList.length]);
  const isLargeExport =
    selectedConversation !== null &&
    (selectedExportMessages.length >= 100 || selectedImageCount >= 25);
  const includesHeavyPdf =
    settings.formats.includes('pdf') ||
    (settings.formats.includes('zip') && settings.formats.length === 1);

  return (
    <div className="tv-app">
      <header className="tv-header">
        <div className="tv-brand">
          <img
            src="/icons/logo.png"
            alt="ThreadVault logo"
            width={24}
            height={24}
            style={{ borderRadius: 5, flexShrink: 0 }}
          />
          <h1>ThreadVault</h1>
          <span className="tv-version">v1.0.0 · Local-First</span>
        </div>
      </header>

      {statusError && <div className="tv-error-box">{statusError}</div>}

      <section className="tv-card">
        <div className="tv-card-title">
          <span>1. Conversation Source</span>
          {selectedConversation?.extraction && (
            <span className={`tv-badge tv-badge-${selectedConversation.extraction.completeness}`}>
              {selectedConversation.extraction.completeness.toUpperCase()}
            </span>
          )}
        </div>

        <div className="tv-row">
          <button
            type="button"
            className="tv-btn tv-btn-primary"
            style={{ flex: 1 }}
            disabled={busyAction !== null}
            onClick={handleCaptureActiveTab}
          >
            {busyAction === 'capture' ? 'Capturing...' : 'Capture ChatGPT Tab'}
          </button>
          <button
            type="button"
            className="tv-btn"
            style={{ flex: 1 }}
            disabled={busyAction !== null}
            onClick={() => fileInputRef.current?.click()}
          >
            {busyAction === 'import' ? 'Importing...' : 'Import Archive'}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            className="tv-file-input"
            accept=".json,.zip,.html,.htm,.md,.markdown"
            onChange={handleImportFiles}
          />
        </div>

        <label className="tv-check" style={{ fontSize: '11.5px', color: '#475569' }}>
          <input
            type="checkbox"
            checked={autoScroll}
            onChange={(e) => setAutoScroll(e.target.checked)}
          />
          Auto-scroll fallback if session API is unavailable
        </label>

        {conversations.length > 0 && (
          <label className="tv-field">
            <span>Loaded Conversation ({conversations.length})</span>
            <div className="tv-row" style={{ gap: 6 }}>
              <select
                style={{ flex: 1, minWidth: 0 }}
                value={selectedConversation?.id ?? ''}
                onChange={(e) => setSelectedConvId(e.target.value)}
              >
                {conversations.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.title} ({c.messages.length} msgs · {c.platform})
                  </option>
                ))}
              </select>
              {selectedConversation && (
                <button
                  type="button"
                  className="tv-btn tv-btn-icon"
                  title="Remove loaded conversation"
                  aria-label="Remove loaded conversation"
                  onClick={() => handleDeleteConversation(selectedConversation.id)}
                >
                  ×
                </button>
              )}
            </div>
          </label>
        )}

        {selectedConversation ? (
          <>
            <div className="tv-meta-line">
              <strong>{selectedConversation.title}</strong> · {selectedConversation.messages.length} messages
              {selectedConversation.extraction?.route
                ? ` · ${formatCaptureRouteLabel(selectedConversation.extraction.route)}`
                : ''}
              {selectedConversation.branches.length > 1
                ? ` · ${selectedConversation.branches.length} branches`
                : ''}
              {selectedConversation.assets.length > 0
                ? ` · ${selectedConversation.assets.length} assets`
                : ''}
            </div>
            {selectedConversation.branches.length > 1 && (
              <div className="tv-pill-row">
                <span className="tv-meta-line" style={{ fontWeight: 600 }}>Branch Scope:</span>
                <button
                  type="button"
                  className={`tv-pill ${settings.advanced.branchScope === 'active' ? 'tv-pill-active' : ''}`}
                  onClick={() =>
                    updateSettingsState((p) => ({
                      ...p,
                      advanced: { ...p.advanced, branchScope: 'active' },
                    }))
                  }
                >
                  Active Branch
                </button>
                <button
                  type="button"
                  className={`tv-pill ${settings.advanced.branchScope === 'all' ? 'tv-pill-active' : ''}`}
                  onClick={() =>
                    updateSettingsState((p) => ({
                      ...p,
                      advanced: { ...p.advanced, branchScope: 'all' },
                    }))
                  }
                >
                  All Branches ({selectedConversation.branches.length})
                </button>
              </div>
            )}
          </>
        ) : (
          <div className="tv-meta-line">
            Open a ChatGPT tab and click Capture, or import an official ChatGPT export (.json / .zip), HTML, or Markdown file.
          </div>
        )}

        {selectedConversation?.extraction?.warnings &&
          selectedConversation.extraction.warnings.length > 0 && (
            <div className="tv-warning-box">
              {selectedConversation.extraction.warnings.map((w, idx) => (
                <div key={idx}>• {w}</div>
              ))}
            </div>
          )}
      </section>

      {selectedConversation && branchMessages.length > 0 && (
        <section className="tv-card" data-testid="message-selection-card">
          <div className="tv-card-title">
            <span>2. Message Selection</span>
            <span className="tv-meta-line" style={{ fontWeight: 600, textTransform: 'none' }}>
              {selectedExportMessages.length} / {branchMessages.length} selected
            </span>
          </div>

          <div className="tv-pill-row">
            <button
              type="button"
              className={`tv-pill ${activeSelectionPreset === 'all' ? 'tv-pill-active' : ''}`}
              onClick={() => applySelectionPreset('all')}
            >
              All ({branchMessages.length})
            </button>
            <button
              type="button"
              className={`tv-pill ${activeSelectionPreset === 'assistant' ? 'tv-pill-active' : ''}`}
              disabled={roleCounts.totalAssistant === 0}
              onClick={() => applySelectionPreset('assistant')}
            >
              Assistant Only ({roleCounts.totalAssistant})
            </button>
            <button
              type="button"
              className={`tv-pill ${activeSelectionPreset === 'user' ? 'tv-pill-active' : ''}`}
              disabled={roleCounts.totalUser === 0}
              onClick={() => applySelectionPreset('user')}
            >
              User Only ({roleCounts.totalUser})
            </button>
            <button
              type="button"
              className={`tv-pill ${activeSelectionPreset === 'none' ? 'tv-pill-active' : ''}`}
              onClick={() => applySelectionPreset('none')}
            >
              Clear
            </button>
            <button
              type="button"
              className="tv-pill"
              style={{ marginLeft: 'auto' }}
              onClick={() => setShowMessagePicker((v) => !v)}
            >
              {showMessagePicker ? 'Hide Messages' : 'Pick Messages'}
            </button>
          </div>

          <div className="tv-meta-line">
            User: {roleCounts.selectedUser}/{roleCounts.totalUser} · Assistant:{' '}
            {roleCounts.selectedAssistant}/{roleCounts.totalAssistant}
            {roleCounts.totalOther > 0
              ? ` · Other: ${roleCounts.selectedOther}/${roleCounts.totalOther}`
              : ''}
            {activeSelectionPreset === 'custom' ? ' · Custom selection' : ''}
          </div>

          {showMessagePicker && (
            <>
              <div className="tv-row" style={{ gap: 6 }}>
                <input
                  type="text"
                  className="tv-search-input"
                  placeholder="Filter messages by text, role, or #number..."
                  value={msgFilterQuery}
                  onChange={(e) => setMsgFilterQuery(e.target.value)}
                />
                {msgFilterQuery.trim() && (
                  <>
                    <button
                      type="button"
                      className="tv-pill"
                      onClick={() => setVisibleMessagesIncluded(true)}
                    >
                      Keep Match
                    </button>
                    <button
                      type="button"
                      className="tv-pill"
                      onClick={() => setVisibleMessagesIncluded(false)}
                    >
                      Drop Match
                    </button>
                  </>
                )}
              </div>

              <div className="tv-msg-list">
                {filteredPickerMessages.length === 0 ? (
                  <div className="tv-meta-line" style={{ padding: 4 }}>
                    No messages match &ldquo;{msgFilterQuery}&rdquo;.
                  </div>
                ) : (
                  filteredPickerMessages.map(({ msg, idx }) => {
                    const checked = !excludedSet.has(msg.id);
                    const imgCount = getMessageImageCount(msg);
                    const roleClass =
                      msg.role === 'user'
                        ? 'tv-role-user'
                        : msg.role === 'assistant'
                          ? 'tv-role-assistant'
                          : 'tv-role-other';
                    const roleLabel =
                      msg.role === 'user'
                        ? 'User'
                        : msg.role === 'assistant'
                          ? 'Assistant'
                          : msg.authorRole || 'Other';

                    return (
                      <label
                        key={msg.id}
                        className={`tv-msg-item ${checked ? '' : 'is-excluded'}`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleMessageIncluded(msg.id)}
                          style={{ marginTop: 2, flexShrink: 0 }}
                        />
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div className="tv-msg-meta">
                            <strong>#{idx + 1}</strong>
                            <span className={`tv-role-pill ${roleClass}`}>{roleLabel}</span>
                            {imgCount > 0 && (
                              <span className="tv-meta-line">
                                [{imgCount} {imgCount === 1 ? 'image' : 'images'}]
                              </span>
                            )}
                          </div>
                          <div className="tv-msg-preview">{getMessagePreviewText(msg)}</div>
                        </div>
                      </label>
                    );
                  })
                )}
              </div>
            </>
          )}
        </section>
      )}

      <section className="tv-card">
        <div className="tv-card-title">
          {selectedConversation && branchMessages.length > 0
            ? '3. Export Formats'
            : '2. Export Formats'}
        </div>
        <div className="tv-formats">
          {(
            [
              ['pdf', 'PDF'],
              ['markdown', 'Markdown'],
              ['html', 'HTML'],
              ['json', 'JSON'],
              ['zip', 'ZIP Package'],
            ] as const
          ).map(([fmt, label]) => (
            <label key={fmt} className="tv-check">
              <input
                type="checkbox"
                checked={settings.formats.includes(fmt)}
                onChange={() => toggleFormat(fmt)}
              />
              {label}
            </label>
          ))}
        </div>
      </section>

      <section className="tv-card">
        <div className="tv-card-title">
          {selectedConversation && branchMessages.length > 0
            ? '4. PDF & Layout Settings'
            : '3. PDF & Layout Settings'}
        </div>
        <div className="tv-grid-2">
          <label className="tv-field">
            <span>Template</span>
            <select
              value={settings.pdf.template}
              onChange={(e) =>
                updateSettingsState((p) => ({
                  ...p,
                  pdf: { ...p.pdf, template: e.target.value as PdfTemplate },
                }))
              }
            >
              <option value="classic">Classic</option>
              <option value="academic">Academic</option>
              <option value="compact">Compact</option>
              <option value="developer">Developer</option>
            </select>
          </label>
          <label className="tv-field">
            <span>Page Size & Orientation</span>
            <div className="tv-row">
              <select
                style={{ flex: 1 }}
                value={settings.pdf.pageSize}
                onChange={(e) =>
                  updateSettingsState((p) => ({
                    ...p,
                    pdf: { ...p.pdf, pageSize: e.target.value as PdfPageSize },
                  }))
                }
              >
                <option value="a4">A4</option>
                <option value="letter">Letter</option>
              </select>
              <select
                style={{ flex: 1 }}
                value={settings.pdf.orientation}
                onChange={(e) =>
                  updateSettingsState((p) => ({
                    ...p,
                    pdf: { ...p.pdf, orientation: e.target.value as PdfOrientation },
                  }))
                }
              >
                <option value="portrait">Portrait</option>
                <option value="landscape">Landscape</option>
              </select>
            </div>
          </label>
          <label className="tv-field">
            <span>Font Size (pt)</span>
            <input
              type="number"
              min={7}
              max={16}
              step={0.5}
              value={settings.pdf.fontSizePt}
              onChange={(e) =>
                updateSettingsState((p) => ({
                  ...p,
                  pdf: { ...p.pdf, fontSizePt: Number(e.target.value) || 10.5 },
                }))
              }
            />
          </label>
          <label className="tv-field">
            <span>Image Quality</span>
            <select
              value={settings.pdf.imageQuality}
              onChange={(e) =>
                updateSettingsState((p) => ({
                  ...p,
                  pdf: { ...p.pdf, imageQuality: e.target.value as ImageQuality },
                }))
              }
            >
              <option value="original">Original</option>
              <option value="high">High</option>
              <option value="medium">Medium</option>
            </select>
          </label>
        </div>

        <div className="tv-grid-2">
          <label className="tv-check">
            <input
              type="checkbox"
              checked={settings.pdf.generateToc}
              onChange={(e) =>
                updateSettingsState((p) => ({
                  ...p,
                  pdf: { ...p.pdf, generateToc: e.target.checked },
                }))
              }
            />
            Table of Contents
          </label>
          <label className="tv-check">
            <input
              type="checkbox"
              checked={settings.pdf.includeTimestamps}
              onChange={(e) =>
                updateSettingsState((p) => ({
                  ...p,
                  pdf: { ...p.pdf, includeTimestamps: e.target.checked },
                }))
              }
            />
            Include Timestamps
          </label>
          <label className="tv-check">
            <input
              type="checkbox"
              checked={settings.pdf.includeCitations}
              onChange={(e) =>
                updateSettingsState((p) => ({
                  ...p,
                  pdf: { ...p.pdf, includeCitations: e.target.checked },
                }))
              }
            />
            Include Citations
          </label>
          <label className="tv-check">
            <input
              type="checkbox"
              checked={settings.pdf.includeImages}
              onChange={(e) =>
                updateSettingsState((p) => ({
                  ...p,
                  pdf: { ...p.pdf, includeImages: e.target.checked },
                }))
              }
            />
            Include Images
          </label>
        </div>

        <details>
          <summary>Advanced Settings</summary>
          <div className="tv-grid-2" style={{ marginTop: 8 }}>
            <label className="tv-field">
              <span>Branch Scope</span>
              <select
                value={settings.advanced.branchScope}
                onChange={(e) =>
                  updateSettingsState((p) => ({
                    ...p,
                    advanced: {
                      ...p.advanced,
                      branchScope: e.target.value as 'active' | 'all',
                    },
                  }))
                }
              >
                <option value="active">Active branch only</option>
                <option value="all">All available branches</option>
              </select>
            </label>
            <label className="tv-field">
              <span>Margin (mm)</span>
              <input
                type="number"
                min={8}
                max={35}
                value={settings.pdf.marginMm}
                onChange={(e) =>
                  updateSettingsState((p) => ({
                    ...p,
                    pdf: { ...p.pdf, marginMm: Number(e.target.value) || 18 },
                  }))
                }
              />
            </label>
            <label className="tv-check">
              <input
                type="checkbox"
                checked={settings.advanced.includeAttachments}
                onChange={(e) =>
                  updateSettingsState((p) => ({
                    ...p,
                    advanced: { ...p.advanced, includeAttachments: e.target.checked },
                  }))
                }
              />
              Include Attachments
            </label>
            <label className="tv-check">
              <input
                type="checkbox"
                checked={settings.advanced.includeSourceMetadata}
                onChange={(e) =>
                  updateSettingsState((p) => ({
                    ...p,
                    advanced: { ...p.advanced, includeSourceMetadata: e.target.checked },
                  }))
                }
              />
              Source Metadata
            </label>
            <label className="tv-check">
              <input
                type="checkbox"
                checked={settings.pdf.includeMessageNumbers}
                onChange={(e) =>
                  updateSettingsState((p) => ({
                    ...p,
                    pdf: { ...p.pdf, includeMessageNumbers: e.target.checked },
                  }))
                }
              />
              Message Numbering
            </label>
            <label className="tv-check">
              <input
                type="checkbox"
                checked={settings.pdf.compactLayout}
                onChange={(e) =>
                  updateSettingsState((p) => ({
                    ...p,
                    pdf: { ...p.pdf, compactLayout: e.target.checked },
                  }))
                }
              />
              Compact Layout
            </label>
          </div>
        </details>
      </section>

      <div className="tv-row">
        <button
          type="button"
          className="tv-btn tv-btn-primary"
          style={{ flex: 1 }}
          disabled={
            !selectedConversation ||
            isRunning ||
            busyAction === 'export' ||
            (selectedExportMessages.length === 0 && !confirmEmptyExport)
          }
          onClick={handleStartExport}
        >
          {isRunning ? `Exporting (${activeJob?.stage})...` : 'Export Conversation'}
        </button>
        <button
          type="button"
          className="tv-btn"
          title="Copy selected messages as Markdown to clipboard"
          disabled={!selectedConversation || selectedExportMessages.length === 0}
          onClick={handleCopyMarkdown}
        >
          {copiedMd ? 'Copied MD!' : 'Copy MD'}
        </button>
        {isRunning && activeJob && (
          <button
            type="button"
            className="tv-btn tv-btn-danger"
            onClick={() => handleCancelJob(activeJob.id)}
          >
            Cancel
          </button>
        )}
      </div>

      {selectedConversation && selectedExportMessages.length === 0 && (
        <div className="tv-warning-box">
          <div>
            {selectedConversation.messages.length === 0 ? (
              <>
                <strong>0 messages detected:</strong> Exporting is disabled to avoid generating an
                empty 2-page PDF.
              </>
            ) : (
              <>
                <strong>0 messages selected:</strong> All {branchMessages.length} messages are
                currently excluded. Select at least one message above to export.
              </>
            )}
          </div>
          <label className="tv-check" style={{ marginTop: 4 }}>
            <input
              type="checkbox"
              checked={confirmEmptyExport}
              onChange={(e) => setConfirmEmptyExport(e.target.checked)}
            />
            Confirm exporting empty conversation (0 messages) anyway
          </label>
        </div>
      )}

      {selectedConversation && isLargeExport && (
        <div className="tv-warning-box" data-testid="large-export-safeguard">
          <div>
            <strong>Large conversation safeguard:</strong>{' '}
            {selectedExportMessages.length} selected messages, {selectedImageCount} images.
            Long live-DOM scroll scans may miss virtualized turns, and image-heavy multi-thousand-page PDFs can require high memory/time.
          </div>
          <div style={{ marginTop: 4 }}>
            Prefer importing an official ChatGPT <code>.zip</code> / <code>conversations.json</code> archive for full history
            {includesHeavyPdf
              ? ', or switch to lightweight formats / lower image settings:'
              : '.'}
          </div>
          <div className="tv-row" style={{ marginTop: 6, flexWrap: 'wrap', gap: 6 }}>
            <button
              type="button"
              className="tv-btn"
              onClick={() => fileInputRef.current?.click()}
            >
              Import Official Archive
            </button>
            {includesHeavyPdf && (
              <button
                type="button"
                className="tv-btn"
                onClick={() =>
                  updateSettingsState((p) => ({
                    ...p,
                    formats: ['markdown', 'html', 'json'],
                  }))
                }
              >
                Use Lightweight Formats (MD / HTML / JSON)
              </button>
            )}
            {settings.pdf.includeImages && selectedImageCount > 0 && (
              <button
                type="button"
                className="tv-btn"
                onClick={() =>
                  updateSettingsState((p) => ({
                    ...p,
                    pdf: { ...p.pdf, includeImages: false },
                  }))
                }
              >
                Disable Include Images
              </button>
            )}
            {settings.pdf.includeImages &&
              selectedImageCount > 0 &&
              settings.pdf.imageQuality !== 'medium' && (
                <button
                  type="button"
                  className="tv-btn"
                  onClick={() =>
                    updateSettingsState((p) => ({
                      ...p,
                      pdf: { ...p.pdf, imageQuality: 'medium' },
                    }))
                  }
                >
                  Lower Image Quality (Medium)
                </button>
              )}
          </div>
        </div>
      )}

      {activeJob && (
        <section className="tv-card">
          <div className="tv-card-title">
            <span>Export Progress</span>
            <span>{activeJob.stage.toUpperCase()}</span>
          </div>
          <div className="tv-progress-bar">
            <div
              className="tv-progress-fill"
              style={{ width: `${computeProgressPercent(activeJob)}%` }}
            />
          </div>
          <div className="tv-meta-line">
            Messages: {activeJob.messagesProcessed} / {activeJob.messagesDiscovered} · Assets:{' '}
            {activeJob.assetsProcessed} / {activeJob.assetsTotal} · Chunks:{' '}
            {activeJob.completedChunks.length} / {Math.max(1, activeJob.totalChunks)} · Elapsed:{' '}
            {formatElapsed(activeJob.createdAt, activeJob.completedAt)}
          </div>
          {activeJob.verification && (
            <div className="tv-meta-line">
              Verified: {activeJob.verification.passed ? 'PASS' : 'FAIL'}
              {activeJob.verification.pdfPageCount
                ? ` · ${activeJob.verification.pdfPageCount} PDF pages`
                : ''}
            </div>
          )}
          {activeJob.errorDetails && <div className="tv-error-box">{activeJob.errorDetails}</div>}
          {activeJob.warnings.length > 0 && (
            <div className="tv-warning-box">
              {activeJob.warnings.slice(0, 3).map((w, i) => (
                <div key={i}>• {w}</div>
              ))}
            </div>
          )}
          <div className="tv-row">
            {(activeJob.stage === 'failed' || activeJob.stage === 'cancelled') && (
              <button
                type="button"
                className="tv-btn"
                onClick={() => handleResumeOrRetryJob(activeJob.id)}
              >
                Retry / Resume
              </button>
            )}
            {(activeJob.stage === 'ready' || activeJob.stage === 'completed') && (
              <button
                type="button"
                className="tv-btn"
                onClick={() => handleDownloadJob(activeJob.id)}
              >
                Download Files ({activeJob.generatedFiles.length})
              </button>
            )}
          </div>
        </section>
      )}

      {recentJobs.length > 0 && (
        <section className="tv-card">
          <div className="tv-card-title">Recent Exports</div>
          <div className="tv-history-list">
            {recentJobs.slice(0, 6).map((j) => (
              <div key={j.id} className="tv-history-item">
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {j.conversationTitle}
                  </div>
                  <div className="tv-meta-line">
                    {j.requestedFormats.join(', ')} · {j.stage}
                  </div>
                </div>
                {j.stage === 'completed' || j.stage === 'ready' ? (
                  <button
                    type="button"
                    className="tv-btn"
                    onClick={() => handleDownloadJob(j.id)}
                  >
                    Save
                  </button>
                ) : j.stage === 'failed' || j.stage === 'cancelled' ? (
                  <button
                    type="button"
                    className="tv-btn"
                    onClick={() => handleResumeOrRetryJob(j.id)}
                  >
                    Resume
                  </button>
                ) : null}
                <button
                  type="button"
                  className="tv-btn tv-btn-icon"
                  title="Remove export record"
                  aria-label="Remove export record"
                  onClick={() => handleDeleteJob(j.id)}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
