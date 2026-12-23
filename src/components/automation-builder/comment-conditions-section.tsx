import { MediaPicker, type MediaPickerProps } from "../media-picker";
import { ChoiceCards, Field, FieldError, ToggleRow } from "./wizard";

/**
 * Which posts a comment reply listens on. "Any post" saves an empty list (and
 * keeps the chosen ones, should someone go back to them); choosing posts opens
 * the same thumbnail picker as the campaign builder (Facebook has no picker,
 * so it takes pasted post IDs).
 */
export function CommentPostsField({
  limited,
  onLimitedChange,
  mediaIds,
  provider,
  accountId,
  notice,
  error,
  onMediaIdsChange,
  onMediaIndexChange,
}: {
  limited: boolean;
  onLimitedChange: (limited: boolean) => void;
  mediaIds: string;
  provider: "INSTAGRAM" | "FACEBOOK";
  /** The Instagram account whose posts can be picked. */
  accountId: MediaPickerProps["accountId"];
  /** Why the posts picked before are not picked any more. */
  notice?: string;
  error?: string | null;
  onMediaIdsChange: (value: string) => void;
  onMediaIndexChange?: MediaPickerProps["onIndexChange"];
}) {
  const selectedIds = mediaIds.split(",").map((id) => id.trim()).filter(Boolean);
  return (
    <>
      <ChoiceCards
        legend="On which posts?"
        name="comment-post-scope"
        className="is-compact"
        value={limited ? "some" : "all"}
        onChange={(value) => onLimitedChange(value === "some")}
        options={[
          { value: "all", label: "Any post", description: "Including posts you publish later" },
          { value: "some", label: "Only posts I choose", description: provider === "INSTAGRAM" ? "Pick posts and Reels" : "Paste the post IDs" },
        ]}
      />
      {limited && provider === "INSTAGRAM" && (
        <>
          <MediaPicker
            accountId={accountId}
            selectedIds={selectedIds}
            onIndexChange={onMediaIndexChange}
            onChange={(ids) => onMediaIdsChange(ids.join(", "))}
          />
          {error ? <FieldError message={error} /> : <PostsNotice text={notice} />}
        </>
      )}
      {limited && provider === "FACEBOOK" && (
        <Field label="Post IDs" error={error} hint="Separate several with commas. A post’s ID is the number at the end of its link.">
          <input
            value={mediaIds}
            onChange={(event) => onMediaIdsChange(event.target.value)}
            placeholder="e.g. 1234567890123456"
          />
        </Field>
      )}
    </>
  );
}

/** Said where posts are picked, after the ones picked on another account were taken out. */
export function PostsNotice({ text }: { text?: string }) {
  if (!text) return null;
  return <p className="builder-callout is-warning" role="status">{text}</p>;
}

export function ReplyOncePerPersonToggle({ checked, onChange, role }: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  role?: "switch";
}) {
  return (
    <ToggleRow
      role={role}
      label="Reply once per person"
      hint="Someone who comments again gets no second reply."
      checked={checked}
      onChange={onChange}
    />
  );
}
