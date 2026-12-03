import { h } from "hastscript";
import { visit } from "unist-util-visit";

const wrapperClass = "markdown-table-scroll";

export function rehypeScrollableTables() {
	/** @param {import('hast').Root} tree */
	return (tree) => {
		visit(tree, { type: "element", tagName: "table" }, (table, index, parent) => {
			if (!parent || index === undefined) return;
			const classes = parent.type === "element" && parent.properties.className;
			if (Array.isArray(classes) && classes.includes(wrapperClass)) return;

			parent.children[index] = h(
				"div",
				{ class: wrapperClass, tabIndex: 0, role: "region", "aria-label": "表格" },
				table,
			);
		});
	};
}
