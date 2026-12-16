/** PROTOTYPE. The one DOM helper the extension's pages build everything with. */
type Child = Node | string | null | false | undefined;

/** Creates an element with a class and children. Strings become text, never markup. */
export function h<Tag extends keyof HTMLElementTagNameMap>(
  tag: Tag,
  className = "",
  ...children: ReadonlyArray<Child>
) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children.filter((child): child is Node | string => Boolean(child)));
  return node;
}
