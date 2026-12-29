import type { InputRef } from "nsh";
import { Input, type InputProps } from "nsh/base";
/** Borderless input, used only inside the message composer. */
export function MessageInput(props: { value: string; onChange: (value: string) => void; onSubmit: () => void; onFocus?: InputProps["onFocus"]; onPressDown?: InputProps["onPressDown"]; onSelectionChange?: InputProps["onSelectionChange"]; onPaste?: InputProps["onPaste"]; placeholder: string; disabled?: boolean; inputRef?: (node: InputRef) => void }) {
  return <Input
    multiline
    ref={props.inputRef}
    value={props.value}
    onChange={({ value }) => props.onChange(value)}
    onSubmit={props.onSubmit}
    {...(props.onFocus ? { onFocus: props.onFocus } : {})}
    {...(props.onPressDown ? { onPressDown: props.onPressDown } : {})}
    {...(props.onSelectionChange ? { onSelectionChange: props.onSelectionChange } : {})}
    onPaste={props.onPaste}
    placeholder={props.placeholder}
    accessibilityLabel="消息"
    submitBehavior="submit"
    disabled={props.disabled}
    testID="composer-input"
    class="min-h-10 max-h-40 min-w-0 flex-1 py-2 text-message text-foreground placeholder:text-faint-foreground"
  />;
}
