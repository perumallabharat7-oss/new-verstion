import { useRef, useState, type DragEvent } from 'react';
import {
  CheckCircle2,
  Download,
  ExternalLink,
  FileText,
  FileUp,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import type { DocumentStatusResponse } from '../shared/types';
import {
  deleteUploadedPdf,
  generateDefaultPdf,
  reindexEmbeddings,
  uploadPdfFile,
} from '../lib/api';

interface AdminPdfViewProps {
  status: DocumentStatusResponse;
  onStatusChange: (next: DocumentStatusResponse) => void;
  onClearLocalProgress: () => void;
  onOpenPdfPage: (pageNumber: number) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function AdminPdfView({
  status,
  onStatusChange,
  onClearLocalProgress,
  onOpenPdfPage,
}: AdminPdfViewProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [generatingDefault, setGeneratingDefault] = useState(false);
  const [reindexing, setReindexing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const handleFile = async (file: File) => {
    setError('');
    setNotice('');
    if (!file.name.toLowerCase().endsWith('.pdf')) {
      setError('Please select a valid .pdf file.');
      return;
    }
    if (file.size > 25 * 1024 * 1024) {
      setError('PDF exceeds the 25 MB upload limit.');
      return;
    }

    setUploading(true);
    try {
      const next = await uploadPdfFile(file);
      onClearLocalProgress();
      onStatusChange(next);
      if (next.document?.embeddingStatus === 'complete') {
        setNotice(
          `Indexed ${next.totalPages} pages into ${next.totalChunks} embedded chunks across 14 modules.`
        );
      } else {
        setNotice(
          `Extracted ${next.totalPages} pages into ${next.totalChunks} chunks. Vector embedding failed (${next.document?.embeddingError ?? 'check API key/quota'}). You can retry embeddings below.`
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'PDF upload failed.');
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = '';
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) handleFile(file);
  };

  const handleReindex = async () => {
    setError('');
    setNotice('');
    setReindexing(true);
    try {
      const next = await reindexEmbeddings();
      onStatusChange(next);
      setNotice('Vector embeddings generated successfully for all PDF chunks.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Embedding generation failed.');
    } finally {
      setReindexing(false);
    }
  };

  const handleGenerateDefault = async () => {
    setError('');
    setNotice('');
    setGeneratingDefault(true);
    try {
      const next = await generateDefaultPdf();
      onClearLocalProgress();
      onStatusChange(next);
      if (next.document?.embeddingStatus === 'complete') {
        setNotice(
          `Generated and indexed ${next.document.fileName} (${next.totalPages} pages, ${next.totalChunks} embedded chunks across all 14 modules).`
        );
      } else {
        setNotice(
          `Generated ${next.document?.fileName ?? 'study PDF'} (${next.totalPages} pages). Vector embedding needs retry: ${next.document?.embeddingError ?? 'check API key/quota'}.`
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to generate the study PDF.');
    } finally {
      setGeneratingDefault(false);
    }
  };

  const handleDelete = async () => {
    setError('');
    setNotice('');
    setRemoving(true);
    try {
      const next = await deleteUploadedPdf();
      onClearLocalProgress();
      onStatusChange(next);
      setNotice('Active PDF and derived indexes have been removed.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove PDF.');
    } finally {
      setRemoving(false);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl sm:text-3xl font-bold text-ink">PDF Management</h1>
        <p className="mt-1 text-sm text-muted">
          Upload your single authorized PDF knowledge source. Uploading a new PDF replaces the
          previous index so no external or stale material ever mixes in.
        </p>
      </div>

      {error && (
        <div className="p-4 rounded-xl bg-[#FFF0E8] border border-[#F5C2A3] text-sm text-[#A63A00]">
          {error}
        </div>
      )}

      {notice && (
        <div className="p-4 rounded-xl bg-brand-50 border border-brand-200 text-sm text-ink flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-brand-600 shrink-0" aria-hidden="true" />
          <span>{notice}</span>
        </div>
      )}

      {/* Upload Dropzone */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
        className={`bg-surface rounded-2xl border-2 border-dashed p-8 sm:p-10 text-center transition-colors ${
          dragging ? 'border-brand-500 bg-brand-50' : 'border-[#DFD5C8]'
        }`}
      >
        <div className="w-12 h-12 rounded-xl bg-brand-100 text-brand-700 flex items-center justify-center mx-auto mb-4">
          <FileUp className="w-6 h-6" aria-hidden="true" />
        </div>
        <h2 className="text-lg font-semibold text-ink">
          {uploading
            ? 'Extracting pages and generating vector embeddings...'
            : status.hasDocument
            ? 'Replace active study notes PDF'
            : 'Upload LLM_RAG_Complete_Student_Notes_Updated.pdf'}
        </h2>
        <p className="mt-1.5 text-sm text-muted max-w-lg mx-auto">
          Drag and drop a text-based PDF here (max 25 MB). Pages are extracted verbatim with
          original page numbers, split into overlapping chunks, and embedded for RAG retrieval.
        </p>

        <input
          ref={inputRef}
          type="file"
          accept="application/pdf,.pdf"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) handleFile(file);
          }}
        />
        <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
          <button
            type="button"
            disabled={uploading || generatingDefault}
            onClick={() => inputRef.current?.click()}
            className="px-5 py-2.5 rounded-lg text-sm font-semibold text-white bg-gradient-to-r from-[#FF8C00] to-[#E87500] hover:from-[#E87500] hover:to-[#C45E00] disabled:opacity-55 transition-all"
          >
            {uploading ? 'Processing PDF...' : 'Choose PDF File'}
          </button>
          <button
            type="button"
            disabled={uploading || generatingDefault}
            onClick={handleGenerateDefault}
            className="inline-flex items-center gap-2 px-4 py-2.5 rounded-lg text-sm font-medium text-brand-800 bg-brand-100 hover:bg-brand-200 disabled:opacity-55 transition-colors"
          >
            <FileText className="w-4 h-4" aria-hidden="true" />
            {generatingDefault ? 'Generating 30-page PDF...' : 'Generate 14-Module Study PDF'}
          </button>
        </div>
      </div>

      {/* Active Document Summary */}
      {status.hasDocument && status.document && (
        <section className="bg-surface rounded-2xl border border-line p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
            <div className="space-y-1 min-w-0">
              <p className="text-xs font-mono text-muted">Active Authorized Source</p>
              <h2 className="text-xl font-bold text-ink truncate">{status.document.fileName}</h2>
              <p className="text-xs text-muted font-mono tabular-nums">
                {formatBytes(status.document.fileSizeBytes)} · Uploaded{' '}
                {new Date(status.document.uploadedAt).toLocaleString()}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => onOpenPdfPage(1)}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium bg-brand-100 text-brand-800 hover:bg-brand-200 whitespace-nowrap shrink-0"
              >
                <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                View PDF
              </button>
              <a
                href="/api/pdf/file?download=1"
                download={status.document.fileName}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium border border-line text-ink hover:bg-black/3 whitespace-nowrap shrink-0"
              >
                <Download className="w-3.5 h-3.5" aria-hidden="true" />
                Download
              </a>
              <button
                type="button"
                disabled={reindexing}
                onClick={handleReindex}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium border border-line text-ink hover:bg-brand-50 disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                {reindexing ? 'Embedding...' : 'Re-index Embeddings'}
              </button>
              <button
                type="button"
                disabled={removing}
                onClick={handleDelete}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium text-[#A63A00] border border-[#F5C2A3] hover:bg-[#FFF0E8] disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                {removing ? 'Removing...' : 'Remove'}
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 pt-4 border-t border-line">
            <div>
              <p className="text-xs text-muted">Original Pages</p>
              <p className="mt-1 text-xl font-bold text-ink tabular-nums">
                {status.document.pageCount}
              </p>
            </div>
            <div>
              <p className="text-xs text-muted">Topics Grouped</p>
              <p className="mt-1 text-xl font-bold text-ink tabular-nums">
                {status.document.topicCount}
              </p>
            </div>
            <div>
              <p className="text-xs text-muted">Indexed Chunks</p>
              <p className="mt-1 text-xl font-bold text-ink tabular-nums">
                {status.document.chunkCount}
              </p>
            </div>
            <div>
              <p className="text-xs text-muted">Vector Embeddings</p>
              <p className="mt-1 text-xl font-bold text-ink tabular-nums">
                {status.document.embeddedChunkCount}/{status.document.chunkCount}
              </p>
              <p className="text-[11px] text-muted">
                {status.document.embeddingStatus === 'complete'
                  ? 'Ready'
                  : status.document.embeddingStatus === 'failed'
                  ? 'Needs retry'
                  : 'Pending'}
              </p>
            </div>
          </div>

          {status.document.embeddingError && (
            <div className="p-3.5 rounded-lg bg-[#FFF0E8] border border-[#F5C2A3] text-xs text-[#A63A00]">
              Embedding note: {status.document.embeddingError}
            </div>
          )}

          {/* Module coverage table */}
          <div className="pt-4 border-t border-line overflow-x-auto">
            <h3 className="text-sm font-semibold text-ink mb-3">14-Module Mapping Breakdown</h3>
            <table className="w-full text-left text-sm min-w-[540px]">
              <thead>
                <tr className="border-b border-line text-xs text-muted">
                  <th className="py-2 pr-3 font-medium">Module</th>
                  <th className="py-2 px-3 font-medium">Topics</th>
                  <th className="py-2 px-3 font-medium">Chunks</th>
                  <th className="py-2 pl-3 font-medium text-right">Source Pages</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {status.modules.map((mod) => (
                  <tr key={mod.number}>
                    <td className="py-2.5 pr-3 font-medium text-ink">
                      {String(mod.number).padStart(2, '0')}. {mod.title}
                    </td>
                    <td className="py-2.5 px-3 font-mono text-xs text-muted tabular-nums">
                      {mod.topicCount}
                    </td>
                    <td className="py-2.5 px-3 font-mono text-xs text-muted tabular-nums">
                      {mod.chunkCount}
                    </td>
                    <td className="py-2.5 pl-3 text-right font-mono text-xs text-muted tabular-nums">
                      {mod.startPage && mod.endPage ? (
                        <button
                          type="button"
                          onClick={() => onOpenPdfPage(mod.startPage!)}
                          className="text-brand-700 hover:underline"
                        >
                          {mod.startPage === mod.endPage
                            ? `p. ${mod.startPage}`
                            : `pp. ${mod.startPage}–${mod.endPage}`}
                        </button>
                      ) : (
                        '—'
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
