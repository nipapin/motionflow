// Diagnostic context only. A matching message does not establish a root cause or close a review.
export const errorGuidance = new Map<string, string>([
  [
    "SEQUENCE_NOT_FOUND",
    "Apply stopped before paste. Compare lookup attempts and replies with the installed project. Check for an offline copy of the sequence.",
  ],
  [
    "SEQUENCE_LOOKUP_TIMEOUT",
    "Premiere did not return a usable lookup result. Check the stage and inspect the project bin before importing again.",
  ],
  [
    "SEQUENCE_CHANGED",
    "Apply stopped to protect the destination timeline. Check whether the active sequence changed during the operation.",
  ],
  [
    "HOST_LOAD_TIMEOUT",
    "The startup script missed the 15-second deadline. Check whether a later call recovered before treating this as a failed edit.",
  ],
  [
    "HOST_BIND_TIMEOUT",
    "Check the action. A binding timeout during Apply blocks the edit. A background startup timeout can recover on the next call.",
  ],
  [
    "PLUGIN_HOST_TIMEOUT",
    "The panel could not identify the Adobe session twice. Check for nearby host startup errors before asking anyone to reinstall plugins.",
  ],
  [
    "ECONNRESET",
    "The download stopped. Compare bytes received and the resume offset to see whether a second connection made progress.",
  ],
  [
    "ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC",
    "The TLS connection failed during download. Check transferred bytes and the resume offset. Keep certificate verification enabled.",
  ],
  [
    "LIBRARY_IO",
    "Apply stopped before import. Check primary_result, recovery and stage to distinguish a failed DLL load from a failure preparing the verified Windows copy.",
  ],
  [
    "HTTP_502",
    "Match the request time and action to gateway and generation logs. The response alone does not identify which upstream failed.",
  ],
  [
    "CHAPTERS_REPLICATE_FAILED",
    "The chapters API reported a Replicate call failure. Check the generation logs at the report time.",
  ],
  [
    "HOST_LOAD_CONVERT",
    "Adobe rejected the startup script. Compare the loaded bundle with the installed copy. Several actions can fail from the same startup problem.",
  ],
  [
    "HOST_LOAD_IO",
    "Check whether Adobe could read the temporary JSX file. A later successful startup can recover the session.",
  ],
  [
    "CAPTION_CLIP_NOT_FOUND",
    "The write stopped because the saved target was missing. Check sequence, clip ID and track after moving, trimming or deleting a clip.",
  ],
  [
    "CAPTION_WRITE_UNDEFINED",
    "The caption write raised a script exception. Capture the host function, failing line and target clip state before assigning a cause.",
  ],
  [
    "PPRO_SILENCE_UNCONFIRMED",
    "Premiere started the edit but did not confirm the cuts. Inspect the timeline before running Silence Remover again.",
  ],
  [
    "AUDIO_EXPORT_MISSING",
    "Check the export and FFmpeg output for empty audio. Look for low disk space on the same account.",
  ],
  [
    "HOST_SCRIPT_FAILED",
    "Adobe returned a generic script error. Identify the last completed host call and check the timeline before repeating the action.",
  ],
  [
    "CAPTION_CREATE_TIMEOUT",
    "Placement may have completed. Check the clip and saved transcript before retrying. Avoid starting a second transcription.",
  ],
  [
    "SILENCE_UNKNOWN",
    "The error could come from export, analysis or editing. Identify the last completed step before repeating any cuts.",
  ],
  [
    "SOURCE_MISSING",
    "The preset project was unavailable at the resolved path. Compare the installed files and catalog mapping before attempting import.",
  ],
  [
    "CAPTION_EFFECT_MISSING",
    "Premiere did not expose the caption effect before verification ended. Check placement timings and component counts. A changed count alone cannot confirm the effect.",
  ],
  [
    "AE_APPLY_TIMEOUT",
    "The first Apply response may be lost after a successful import. Check for an existing layer before repeating the action.",
  ],
  [
    "ENOSPC",
    "The destination volume ran out of space. Check the temporary directory as well as the install location.",
  ],
]);
