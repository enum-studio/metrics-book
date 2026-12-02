from metrics_book.remote import JsonObject, JsonValue
from metrics_book.remote.display import literal


def _node(node: JsonObject) -> str:
    text = (
        f"{literal(node['id'])} "
        f"[{literal(node['node_kind'])}; {literal(node['layer'])}; "
        f"depth={literal(node['depth'])}; template={literal(node['from_template'])}] "
        f"{literal(node['name'])}"
    )
    if node["label"] is not None:
        text += f" ({literal(node['label'])})"
    table = node["table"]
    if isinstance(table, dict):
        text += f"; table={literal(table['id'])} ({literal(table['name'])})"
    return text


def lineage_text(data: JsonValue) -> str:
    """Preview a schema-checked API graph, preserving group and member order."""
    assert isinstance(data, dict)
    lines = [
        f"Lineage: direction={literal(data['direction'])} "
        f"level={literal(data['level'])} depth={literal(data['depth'])}",
        f"hidden_count: {literal(data['hidden_count'])}; "
        f"truncated: {literal(data['truncated'])}",
        "Nodes:",
    ]
    nodes, edges = data["nodes"], data["edges"]
    assert isinstance(nodes, list) and isinstance(edges, list)
    for node in nodes:
        assert isinstance(node, dict)
        if node["kind"] == "group":
            lines.append(
                f"  {literal(node['id'])} [group; first={literal(node['first'])}; "
                f"last={literal(node['last'])}]"
            )
            members = node["members"]
            assert isinstance(members, list)
            for member in members:
                assert isinstance(member, dict)
                lines.append(f"    {_node(member)}")
        else:
            lines.append(f"  {_node(node)}")
    lines.append("Edges (child -> parent):")
    for edge in edges:
        assert isinstance(edge, dict)
        lines.append(
            f"  {literal(edge['child_id'])} -> {literal(edge['parent_id'])} "
            f"[{literal(edge['edge_type'])}; {literal(edge['level'])}]"
        )
    return "\n".join(lines)
