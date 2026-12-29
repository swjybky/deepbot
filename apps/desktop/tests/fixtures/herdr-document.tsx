import { mount, signal, Text, View } from "nsh";
import { Pressable } from "../../ui/components";
import { HerdrDocument } from "../../ui/features/herdr/dock/HerdrDocument";
import { toggleHerdrDock } from "../../ui/state/herdr-dock";
import { appSurface } from "../../ui/state/ui";

appSurface.set("herdr");
toggleHerdrDock();
const path = signal("README.md");
const saved = signal("");
const jump = signal(0);
const files = signal<Record<string, string>>({
  "README.md": "# Welcome\n\n" + "Body\n\n".repeat(100) + "## **Second** page\n\nDetails",
  "data.csv": "Name,Value\r\na,b\r\n",
  "remote.tsv": "One\tTwo\n1\t2",
});
mount(() => <View class="flex-1">
  <View class="flex-row gap-2">
    <Each of={Object.keys(files())} key={name => name}>
      {name => <Pressable onPress={() => path.set(name())}><Text>{name()}</Text></Pressable>}
    </Each>
    <Pressable onPress={() => jump.update(n => n + 1)}><Text>跳行</Text></Pressable>
    <Pressable onPress={() => files.update(f => ({ ...f, [path()]: "updated" }))}><Text>外部更新</Text></Pressable>
  </View>
  <Text>{saved()}</Text>
  <Each of={[path()]} key={name => name}>
    {name => <HerdrDocument place={name()} path={name()} content={files()[name()]!} readOnly={name() === "remote.tsv"}
      jump={jump()} save={async (content, original) => {
        if (files()[name()] !== original) {
          saved.set("conflict");
          throw new Error("conflict");
        }
        files.update(f => ({ ...f, [name()]: content }));
        saved.set("saved=" + content.split(/\r?\n/)[0]);
      }} />}
  </Each>
</View>);
