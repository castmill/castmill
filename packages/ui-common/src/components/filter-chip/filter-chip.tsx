/** @jsxImportSource solid-js */
import { BsCheck2 } from 'solid-icons/bs';

import './filter-chip.scss';

export interface FilterChipProps {
  /** Visible label, also the accessible name. */
  name: string;
  isActive: boolean;
  disabled?: boolean;
  onToggle: () => void;
}

/**
 * A pill that turns a list filter on or off. It wraps a real checkbox, so
 * keyboard (Space) and screen readers work as for any checkbox.
 */
export const FilterChip = (props: FilterChipProps) => {
  return (
    <label
      class="castmill-filter-chip"
      classList={{ active: props.isActive, disabled: !!props.disabled }}
    >
      <input
        type="checkbox"
        class="castmill-filter-chip-input"
        checked={props.isActive}
        disabled={props.disabled}
        onChange={(e) => {
          // Keep the box in sync with the state even if the toggle is ignored.
          e.currentTarget.checked = props.isActive;
          if (!props.disabled) props.onToggle();
        }}
      />
      <span class="castmill-filter-chip-check" aria-hidden="true">
        <BsCheck2 />
      </span>
      <span class="castmill-filter-chip-label">{props.name}</span>
    </label>
  );
};
