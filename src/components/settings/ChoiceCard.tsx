/**
 * One choice of a few, as a card with a title and a line of explanation: a radio button a whole row wide, so it is
 * easy to hit and the explanation is read before choosing. Put the cards of one question in a <fieldset> with a
 * <legend>, and give them all the same `name`. Arrow keys move between them, as with any radio buttons.
 */
export default function ChoiceCard({ name, checked, onPick, title, children, disabled }: {
  name: string;
  checked: boolean;
  onPick: () => void;
  title: string;
  children: React.ReactNode;
  disabled?: boolean;
}) {
  return (
    <label className={`flex items-start gap-3 rounded-md border p-3 transition-colors ${disabled ? "opacity-60" : "cursor-pointer"} ${checked ? "border-accent bg-accent/5" : "border-line hover:border-line-2"}`}>
      <input type="radio" name={name} className="mt-1 h-4 w-4 accent-accent shrink-0" checked={checked} onChange={onPick} disabled={disabled} />
      <span className="min-w-0">
        <span className="block text-sm font-semibold text-ink">{title}</span>
        <span className="block text-sm text-muted mt-0.5">{children}</span>
      </span>
    </label>
  );
}
