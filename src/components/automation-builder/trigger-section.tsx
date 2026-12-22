import { Field } from "./wizard";

/** The saved match modes, plus "phrase": "contains" with the words read as one phrase. */
export type CommentKeywordMode = "any" | "all" | "exact" | "regex" | "contains" | "phrase";

export function CommentKeywordControls({
  mode,
  negativeKeywords,
  onModeChange,
  onNegativeKeywordsChange,
}: {
  mode: CommentKeywordMode;
  negativeKeywords: string;
  onModeChange: (mode: CommentKeywordMode) => void;
  onNegativeKeywordsChange: (value: string) => void;
}) {
  return (
    <div className="builder-field-row">
      <Field label="How should the words match?">
        <select value={mode} onChange={(event) => onModeChange(event.target.value as CommentKeywordMode)}>
          <option value="any">Any one of the words</option>
          <option value="all">All of the words</option>
          <option value="phrase">The words as one phrase</option>
          <option value="contains">Any of the words, even inside longer words</option>
          <option value="exact">The whole comment, exactly</option>
          <option value="regex">Advanced pattern (regex)</option>
        </select>
      </Field>
      <Field label="Words to ignore" optional hint="Comments with these words get no reply. Whole words only: “no” does not stop “know”.">
        <input value={negativeKeywords} onChange={(event) => onNegativeKeywordsChange(event.target.value)} placeholder="spam, scam" />
      </Field>
    </div>
  );
}
