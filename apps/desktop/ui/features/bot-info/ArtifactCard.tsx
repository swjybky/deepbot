import { View, type ViewRef } from "nsh";
import { ActionRow, measureRect } from "../../components";
import type { Artifact } from "../../state/runtime";
import { openLibraryPreview } from "../../state/ui";

/** A work product shared by the library tab and the work detail. */
export function ArtifactCard(props: { artifact: Artifact; onPreview?: (artifact: Artifact) => void }) {
  let rowRef: ViewRef | undefined;
  return <View ref={node => { rowRef = node; }}>
    <ActionRow
      title={props.artifact.name}
      accessibilityLabel={`预览资料 ${props.artifact.name}`}
      testID={`artifact-${props.artifact.id}`}
      onPress={() => {
        if (props.onPreview) props.onPreview(props.artifact);
        else void measureRect(rowRef).then(rect => openLibraryPreview({ kind: "artifact", item: props.artifact }, rect));
      }}
    />
  </View>;
}
