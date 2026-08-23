export type ToolEffect = "read" | "write" | "state";

const TOOL_EFFECTS = {
  apply_field_batch_changes: "write",
  apply_whole_card_changes: "write",
  submit_match_result: "state",
  submit_batch_match_results: "state",
  submit_whole_card_merge_batch: "state",
  read_file: "read",
  read_report_excerpt: "read",
  grep: "read",
  glob: "read",
  ls: "read",
  bash_output: "read",
  wait: "read",
  write_file: "write",
  edit_file: "write",
  multi_edit: "write",
  upsert_report_section: "write",
  skip_report_card_changes: "state",
  reject_report_card_match: "state",
  bash: "write",
  kill_shell: "write",
  mark_no_update: "state"
} as const;

export const STAGED_CARD_MATCH_TOOL_NAME = "submit_match_result" as const;
export const STAGED_CARD_BATCH_MATCH_TOOL_NAME = "submit_batch_match_results" as const;
export const STAGED_CARD_WHOLE_CARD_MERGE_BATCH_TOOL_NAME = "submit_whole_card_merge_batch" as const;

export const REPORT_CARD_MERGE_TOOL_NAMES = {
  whole_card: ["apply_whole_card_changes", "skip_report_card_changes", "reject_report_card_match"],
  field_batch: ["apply_field_batch_changes", "skip_report_card_changes", "reject_report_card_match"]
} as const;

export type ReportCardMergeToolName = (typeof REPORT_CARD_MERGE_TOOL_NAMES)[keyof typeof REPORT_CARD_MERGE_TOOL_NAMES][number];

export function reportCardMergeToolNames(mode: "whole_card" | "field_batch"): readonly ReportCardMergeToolName[] {
  return REPORT_CARD_MERGE_TOOL_NAMES[mode];
}

export function isReportCardMergeToolName(name: string): name is ReportCardMergeToolName {
  return name === "apply_whole_card_changes" ||
    name === "apply_field_batch_changes" ||
    name === "skip_report_card_changes" ||
    name === "reject_report_card_match";
}

export type BuiltinToolName = keyof typeof TOOL_EFFECTS;

export function classifyToolEffects(name: string): ToolEffect {
  const effect = TOOL_EFFECTS[name as BuiltinToolName];
  if (effect === undefined) {
    throw new Error(`Unknown tool: ${name}`);
  }

  return effect;
}

export function isReadTool(name: string): boolean {
  return classifyToolEffects(name) === "read";
}

export function isWriteTool(name: string): boolean {
  return classifyToolEffects(name) === "write";
}
