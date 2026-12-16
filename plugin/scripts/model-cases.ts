export interface ModelCase {
  name: string;
  format: "md" | "canvas" | "json" | "yaml" | "text";
  base: string;
  edited: string;
  styleOnly?: boolean;
}

const canvasBase = `{
\t"nodes":[
\t\t{"id":"n1","type":"text","text":"hello","x":0,"y":0,"width":200,"height":80},
\t\t{"id":"n2","type":"text","text":"world","x":300,"y":0,"width":200,"height":80}
\t],
\t"edges":[
\t\t{"id":"e1","fromNode":"n1","toNode":"n2"}
\t]
}`;

const canvasEdited = `{
\t"nodes":[
\t\t{"id":"n1","type":"text","text":"hello there","x":40,"y":0,"width":200,"height":80},
\t\t{"id":"n2","type":"text","text":"world","x":300,"y":0,"width":200,"height":80},
\t\t{"id":"n3","type":"text","text":"new 😀","x":0,"y":200,"width":100,"height":40}
\t],
\t"edges":[],
\t"metadata":{"version":"1.0"}
}`;

export const cases: ModelCase[] = [
  { name: "md-body", format: "md", base: "hello\n", edited: "hello world\n" },
  { name: "md-empty", format: "md", base: "", edited: "first line\n" },
  { name: "md-emoji", format: "md", base: "a😀b\ncafé 𝄞\n", edited: "a😀xb\ncafé 𝄞 end\n" },
  {
    name: "md-fm-add-key",
    format: "md",
    base: "---\ntitle: A\n---\nbody\n",
    edited: "---\ntitle: A\ndue: 2026-11-02\ntags:\n  - x\n  - y\n---\nbody\n",
  },
  {
    name: "md-fm-change",
    format: "md",
    base: "---\ntitle: Hello\nstatus: draft\n---\n\ntext\n",
    edited: "---\ntitle: Hi\nstatus: draft\n---\n\ntext\n",
  },
  {
    name: "md-fm-remove-key",
    format: "md",
    base: "---\ntitle: A\nold: 1\n---\nbody\n",
    edited: "---\ntitle: A\n---\nbody\n",
  },
  { name: "md-fm-remove-all", format: "md", base: "---\ntitle: A\n---\nbody\n", edited: "body\n" },
  { name: "md-fm-new", format: "md", base: "body\n", edited: "---\ntitle: New\nlist: [1, 2]\n---\nbody\n" },
  {
    name: "md-fm-invalid",
    format: "md",
    base: "---\ntitle: [unclosed\n---\nbody\n",
    edited: "---\ntitle: [unclosed\n---\nbody changed\n",
  },
  {
    name: "md-fm-comments",
    format: "md",
    base: "---\ntitle: Hello   # keep me\n# tags below\ntags: [a, b]\n---\nbody\n",
    edited: "---\ntitle: Hi   # keep me\n# tags below\ntags: [a, b]\n---\nbody\n",
    styleOnly: true,
  },
  {
    name: "md-fm-crlf",
    format: "md",
    base: "---\r\ntitle: A\r\n---\r\nbody\r\n",
    edited: "---\r\ntitle: B\r\n---\r\nbody\r\n",
  },
  { name: "canvas-edit", format: "canvas", base: canvasBase, edited: canvasEdited },
  { name: "canvas-empty", format: "canvas", base: '{\n\t"nodes":[],\n\t"edges":[]\n}', edited: canvasBase },
  {
    name: "json-nested",
    format: "json",
    base: '{\n  "a": 1,\n  "nested": {\n    "x": "y",\n    "z": [1, 2]\n  }\n}\n',
    edited: '{\n  "a": 2,\n  "nested": {\n    "x": "y",\n    "w": true\n  },\n  "new": null\n}\n',
  },
  {
    name: "json-tabs",
    format: "json",
    base: '{\n\t"theme": "dark",\n\t"size": 14\n}',
    edited: '{\n\t"theme": "light",\n\t"size": 14.5,\n\t"vim": false\n}',
  },
  {
    name: "json-compact",
    format: "json",
    base: '{"a":1,"b":{"c":2}}',
    edited: '{"a":1,"b":{"c":3},"d":[1,"two",{"k":1}]}',
  },
  { name: "json-set", format: "json", base: '[\n  "a",\n  "b"\n]\n', edited: '[\n  "b",\n  "c",\n  "a"\n]\n' },
  {
    name: "json-numeric-keys",
    format: "json",
    base: '{\n  "b": 1,\n  "10": 2,\n  "2": 3\n}\n',
    edited: '{\n  "b": 1,\n  "10": 5,\n  "2": 3,\n  "a": 0\n}\n',
  },
  { name: "json-root-scalar", format: "json", base: "5", edited: "6" },
  {
    name: "json-numbers",
    format: "json",
    base: '{\n  "i": 1,\n  "f": 1.5,\n  "e": 1e21,\n  "s": 0.000001\n}\n',
    edited: '{\n  "i": 2,\n  "f": 1.25,\n  "e": 1e21,\n  "s": 1e-7\n}\n',
  },
  {
    name: "yaml-map",
    format: "yaml",
    base: "title: Weekly report\nowners:\n  - sam\n  - alex\n",
    edited: "title: Monthly report\nowners:\n  - sam\n  - alex\nextra: 1\n",
  },
  { name: "yaml-fresh-list", format: "yaml", base: "- a\n- b\n", edited: "- b\n- c\n" },
  {
    name: "yaml-comments",
    format: "yaml",
    base: "# head\ntitle: A   # note\nflow: [x, y]\nlist:\n- 1\n- 2\n",
    edited: "# head\ntitle: B   # note\nflow: [x, y]\nlist:\n- 1\n- 2\n",
    styleOnly: true,
  },
  {
    name: "text-css",
    format: "text",
    base: "body { color: red; }\n",
    edited: "body { color: blue; }\n.new { margin: 0 }\n",
  },
];
