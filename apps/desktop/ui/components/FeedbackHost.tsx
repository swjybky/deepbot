import { cleanup, Overlay, Text, type ViewRef } from "nsh";
import { Toast, ToastStack } from "nsh/base";
import { dismissFeedback, feedbackActionFor, feedbackEntries, pauseFeedback, type Feedback, type FeedbackLevel } from "../state/feedback";
import { Button } from "./Button";
import { IconButton } from "./IconButton";

const labels: Record<FeedbackLevel, string> = { success: "成功", info: "信息", warning: "警告", error: "错误" };
type LevelStyle = { container: string; text: string };
const neutralStyle: LevelStyle = {
  container: "bg-popover border-input text-popover-foreground dark:bg-[#2A2A2E] dark:border-[#424248] dark:text-[#F2F2F0]",
  text: "text-popover-foreground dark:text-[#F2F2F0]",
};
export const feedbackLevelStyles: Record<FeedbackLevel, LevelStyle> = {
  success: neutralStyle,
  info: neutralStyle,
  warning: {
    container: "bg-feedback-warning-bg border-feedback-warning text-feedback-warning",
    text: "text-feedback-warning",
  },
  error: {
    container: "bg-feedback-error-bg border-feedback-error text-feedback-error",
    text: "text-feedback-error",
  },
};

/** Mount in each native root: the surface, or the currently open Modal. */
export function FeedbackHost(props: { anchor?: ViewRef | null; width?: number }) {
  cleanup(() => pauseFeedback(false));
  const newest = () => feedbackEntries().filter(entry => entry.status !== "ending").at(-1);
  return <If when={feedbackEntries().length > 0}><Overlay anchor={props.anchor ?? null} placement="bottom" margin={16}
    class={props.anchor ? "items-center" : "top-16 left-4 right-4 items-center"} style={{ pointerEvents: "box-none" }}
    onCancel={newest() ? () => { const entry = newest(); if (entry) dismissFeedback(entry.id); } : undefined}>
    <ToastStack class="w-full max-w-[480px]" style={props.anchor && props.width ? { width: props.width } : undefined}
      placement="topCenter" onExpandedChange={({ expanded }) => pauseFeedback(expanded)} closeOnEscape={false}>
      <Each of={feedbackEntries()} key={entry => entry.id}>{(entry) => {
        const value = () => entry().value as Feedback;
        const action = () => feedbackActionFor(entry().id);
        const style = () => feedbackLevelStyles[value().level];
        return <Toast transitionStatus={entry().status} accessibilityLabel={`${labels[value().level]}：${value().message}`} onDismissRequest={() => dismissFeedback(entry().id)} testID={`feedback-${value().level}`} class={`w-full flex-row items-center rounded-card border shadow-popover ${props.anchor ? "gap-1 py-[7px] pl-4 pr-2" : "gap-3 px-4 py-3"} ${style().container}`}>
          <Text class={`min-w-0 flex-1 text-body ${style().text}`} testID="feedback-message">{labels[value().level]}：{value().message}</Text>
          <If when={!!action()}>
            <Button
              label={action()!.label}
              variant="secondary"
              size="sm"
              testID={action()!.testID}
              onPress={() => {
                const current = action();
                dismissFeedback(entry().id);
                current?.onPress();
              }}
            />
          </If>
          <IconButton icon="close" variant="ghost" label="关闭提示" onPress={() => dismissFeedback(entry().id)} />
        </Toast>;
      }}</Each>
    </ToastStack>
  </Overlay></If>;
}
