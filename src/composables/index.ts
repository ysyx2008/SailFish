/**
 * Composables 索引文件
 * 统一导出所有 composables
 */

export { useMarkdown } from './useMarkdown'
export { useDocumentUpload } from './useDocumentUpload'
export type { ParsedDocument } from './useDocumentUpload'
export { useContextStats } from './useContextStats'
export type { ContextStatsResult } from './useContextStats'
export { useHostProfile } from './useHostProfile'
export type { HostProfile } from './useHostProfile'
export { useAgentMode } from './useAgentMode'
export type { AgentTaskGroup, VirtualItem } from './useAgentMode'
export { useLocalFs } from './useLocalFs'
export type { LocalFileInfo, DriveInfo, SpecialFolder } from './useLocalFs'
export { useMentions } from './useMentions'
export type { MentionType, MentionCommand, MentionSuggestion, SelectedMention, FileInfo } from './useMentions'
export {
  useSpeechRecognition,
  checkAudioDevicesGlobal,
  initSpeechGlobal,
  refreshSpeechPackAvailability,
  SPEECH_PACK_NOT_INSTALLED,
  MAX_RECORDING_DURATION_SEC,
} from './useSpeechRecognition'
export type { SpeechRecognitionStatus, TranscriptionResult, UseSpeechRecognitionOptions } from './useSpeechRecognition'
export {
  useSpeechPackInstall,
  retainSpeechPackInstallUi,
  releaseSpeechPackInstallUi,
  refreshSpeechPackStatus,
  installSpeechPackOnline,
} from './useSpeechPackInstall'
export { useImageUpload, pendingImageToAttachment, restorePendingImagesFromDraft } from './useImageUpload'
export type { PendingImage } from './useImageUpload'
export { useAttachmentActions } from './useAttachmentActions'
export type { AttachmentActionTarget } from './useAttachmentActions'
export { planComposerPaste, ingestComposerAttachments } from './useComposerPaste'
export type { ComposerPastePlan } from './useComposerPaste'
export { useToast, toast } from './useToast'
export type { Toast, ToastType } from './useToast'
export { useConversationWarmup, resolveWarmBudget } from './useConversationWarmup'
