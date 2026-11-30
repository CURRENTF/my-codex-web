import { File as FileIcon, SpinnerGap, X } from "@phosphor-icons/react";
import type { UploadedAttachment } from "@codex-web/shared-types";
import { appUrl } from "../lib/app-base";

function formatAttachmentSize(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes < 1_024 * 1_024) return `${Math.ceil(bytes / 1_024)} KiB`;
  return `${(bytes / 1_024 / 1_024).toFixed(1)} MiB`;
}

export function ComposerAttachmentList({ attachments, pendingUploads, removeAttachment }: {
  attachments: readonly UploadedAttachment[];
  pendingUploads: ReadonlyArray<{ id: string; name: string }>;
  removeAttachment(attachment: UploadedAttachment): Promise<void>;
}) {
  if (!attachments.length && !pendingUploads.length) return null;
  return <div className="attachment-tray" aria-label="待发送附件">
  {attachments.map((attachment) => <div className={`attachment-chip ${attachment.kind}`} key={attachment.id}>
    {attachment.kind === "image" ? <img src={appUrl(attachment.url)} alt={attachment.name} /> : <span className="attachment-file-icon"><FileIcon size={18} /></span>}
    <span className="attachment-copy"><strong>{attachment.name}</strong><small>{formatAttachmentSize(attachment.size)}</small></span>
    <button type="button" aria-label={`移除附件 ${attachment.name}`} data-tooltip="移除附件" onClick={() => void removeAttachment(attachment)}><X size={12} /></button>
  </div>)}
  {pendingUploads.map((upload) => <div className="attachment-chip uploading" key={upload.id}><span className="attachment-file-icon"><SpinnerGap className="spinning" size={18} /></span><span className="attachment-copy"><strong>{upload.name}</strong><small>正在上传</small></span></div>)}
  </div>;
}
