import type { ExportJob, JobChunkRecord, JobStage } from '../core/models/job';
import { DEFAULT_EXPORT_SETTINGS, type ExportSettings } from '../core/models/settings';
import { db, type StoredArtifactRecord } from './database';

export async function createJob(job: ExportJob): Promise<void> {
  await db.jobs.put(job);
}

export async function getJob(jobId: string): Promise<ExportJob | undefined> {
  return db.jobs.get(jobId);
}

export async function updateJob(
  jobId: string,
  patch: Partial<ExportJob>,
): Promise<ExportJob | undefined> {
  const updatedAt = new Date().toISOString();
  await db.jobs.update(jobId, { ...patch, updatedAt });
  return db.jobs.get(jobId);
}

export async function listJobs(limit = 30): Promise<ExportJob[]> {
  const rows = await db.jobs.orderBy('createdAt').reverse().limit(limit).toArray();
  return rows;
}

export async function getRecoverableJobs(): Promise<ExportJob[]> {
  const activeStages: JobStage[] = [
    'queued',
    'collecting',
    'normalizing',
    'assets',
    'rendering_pdf',
    'rendering_markdown',
    'rendering_html',
    'rendering_json',
    'packaging_zip',
    'verifying',
  ];
  return db.jobs.where('stage').anyOf(activeStages).toArray();
}

export async function saveChunkCheckpoint(chunk: JobChunkRecord): Promise<void> {
  await db.chunks.put(chunk);
}

export async function getJobChunks(jobId: string): Promise<JobChunkRecord[]> {
  return db.chunks.where('jobId').equals(jobId).sortBy('chunkIndex');
}

export async function clearJobChunks(jobId: string): Promise<void> {
  await db.chunks.where('jobId').equals(jobId).delete();
}

export async function saveArtifact(record: StoredArtifactRecord): Promise<void> {
  await db.artifacts.put(record);
}

export async function getArtifact(id: string): Promise<StoredArtifactRecord | undefined> {
  return db.artifacts.get(id);
}

export async function getJobArtifacts(jobId: string): Promise<StoredArtifactRecord[]> {
  return db.artifacts.where('jobId').equals(jobId).toArray();
}

export async function deleteJobData(jobId: string): Promise<void> {
  await db.transaction('rw', db.jobs, db.chunks, db.artifacts, async () => {
    await db.jobs.delete(jobId);
    await db.chunks.where('jobId').equals(jobId).delete();
    await db.artifacts.where('jobId').equals(jobId).delete();
  });
}

export async function loadSettings(): Promise<ExportSettings> {
  const rec = await db.settings.get('export_settings');
  if (!rec) return structuredClone(DEFAULT_EXPORT_SETTINGS);
  return {
    ...DEFAULT_EXPORT_SETTINGS,
    ...rec.value,
    pdf: { ...DEFAULT_EXPORT_SETTINGS.pdf, ...rec.value.pdf },
    markdown: { ...DEFAULT_EXPORT_SETTINGS.markdown, ...rec.value.markdown },
    html: { ...DEFAULT_EXPORT_SETTINGS.html, ...rec.value.html },
    advanced: { ...DEFAULT_EXPORT_SETTINGS.advanced, ...rec.value.advanced },
  };
}

export async function saveSettings(settings: ExportSettings): Promise<void> {
  await db.settings.put({
    key: 'export_settings',
    value: settings,
    updatedAt: new Date().toISOString(),
  });
}
