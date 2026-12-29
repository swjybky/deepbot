import type { InputRef } from "nsh";
import { Input } from "nsh/base";

export interface MultilineFieldProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string | undefined;
  accessibilityLabel: string;
  onSubmit?: () => void;
  autoFocus?: boolean;
  readonly?: boolean;
  maxLength?: number;
  inputRef?: (node: InputRef) => void;
  minHeight?: number;
  maxHeight?: number;
  testID?: string | undefined;
}

/** Lightweight multi-line bordered text input shared by bot-info modal editors. */
export function MultilineField(props: MultilineFieldProps) {
  return (
    <Input
      multiline
      submitBehavior="newline"
      value={props.value}
      onChange={({ value }) => props.onChange(value)}
      onSubmit={props.onSubmit}
      placeholder={props.placeholder}
      accessibilityLabel={props.accessibilityLabel}
      autoFocus={props.autoFocus}
      readonly={props.readonly}
      maxLength={props.maxLength}
      ref={props.inputRef}
      testID={props.testID}
      class="w-full rounded-field border border-input bg-card px-3 py-2.5 text-body text-foreground placeholder:text-faint-foreground focus:border-ring"
      style={{
        minHeight: props.minHeight ?? 140,
        maxHeight: props.maxHeight ?? 260,
      }}
    />
  );
}
