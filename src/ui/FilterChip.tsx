// Filter chip (docs/ux.md §11.4): Etikett XS mode + UI XS value on --k-bg-chip, no frame.
import { memo } from "react";

export interface FilterChipProps {
  /** RE, NOT, LABEL, FUZZY, FAULTS ... */
  mode: string;
  /** untrusted text from the user or the cluster; rendered as text */
  value?: string;
  /** keyboard chip focus (filter.chipFocusLeft/Right); draws the 2px ring */
  focused?: boolean;
  /** mouse parity for filter.chipRemove */
  onRemove?: () => void;
}

export const FilterChip = memo(function FilterChip({ mode, value, focused, onRemove }: FilterChipProps) {
  return (
    <span
      className="k-fchip"
      data-focus={focused || undefined}
      onClick={onRemove}
      title={onRemove ? "Remove filter" : undefined}
    >
      <span className="t-label">{mode}</span>
      {value !== undefined && value !== "" && <span className="k-fchip-value t-ui">{value}</span>}
    </span>
  );
});
