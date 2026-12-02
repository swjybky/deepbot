import { Input } from "nsh/base";
import { View, type InputRef, type JSX } from "nsh";

export interface TextFieldProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string | undefined;
  /** Required when no visible label sits next to the field. */
  accessibilityLabel: string;
  /** center: a single name-like value under an illustration (创建新 Bot). left (default): forms. */
  align?: "left" | "center";
  onSubmit?: () => void;
  onBlur?: () => void;
  autoFocus?: boolean;
  inputRef?: (node: InputRef) => void;
  maxLength?: number;
  masked?: boolean;
  readonly?: boolean;
  leading?: JSX.Element;
  trailing?: JSX.Element;
  monospace?: boolean;
  testID?: string | undefined;
}

/** A bordered single-line text field. Constraints: design/components/input.md */
export function TextField(props: TextFieldProps) {
  const decorated = Boolean(props.leading || props.trailing);
  const field = (
    <Input
      value={props.value}
      onChange={({ value }) => props.onChange(value)}
      onSubmit={props.onSubmit}
      onBlur={props.onBlur}
      placeholder={props.placeholder}
      accessibilityLabel={props.accessibilityLabel}
      autoFocus={props.autoFocus}
      ref={props.inputRef}
      maxLength={props.maxLength}
      masked={props.masked}
      readonly={props.readonly}
      testID={props.testID}
      class={`text-foreground placeholder:text-faint-foreground ${props.monospace ? "font-mono text-label" : "text-body"} ${decorated ? "h-full min-w-0 flex-1" : "h-10 w-full rounded-field border border-input bg-card px-3 focus:border-ring"}`}
      style={{ textAlign: props.align === "center" ? "center" : "left" }}
    />
  );
  return decorated ? <View class="h-10 w-full flex-row items-center gap-2 rounded-field border border-input bg-card px-3 focus-within:border-ring">
    {props.leading}{field}{props.trailing}
  </View> : field;
}
