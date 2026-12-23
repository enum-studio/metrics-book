from metrics_book.remote import JsonValue
from metrics_book.remote.display import literal


def connections_text(data: JsonValue) -> str:
    assert isinstance(data, dict)
    connections = data["connections"]
    credentials = data["service_account_credentials"]
    assert isinstance(connections, list) and isinstance(credentials, list)
    lines = ["Connections:" if connections else "Connections: none"]
    for connection in connections:
        assert isinstance(connection, dict)
        client, person = connection["client"], connection["person"]
        assert isinstance(client, dict) and isinstance(person, dict)
        lines.append(
            f"  client: {literal(client['name'])}; client_id: {literal(client['id'])}; "
            f"person: {literal(person['email'])}; person_id: {literal(person['id'])}"
        )
        shown = (
            "kind",
            "id",
            "scopes",
            "created_at",
            "last_used_at",
            "expires_at",
            "revoke",
        )
        lines.extend(f"    {name}: {literal(connection[name])}" for name in shown)
    lines.append(
        "Service-account credentials:"
        if credentials
        else "Service-account credentials: none"
    )
    for credential in credentials:
        assert isinstance(credential, dict)
        lines.append(f"  account: {literal(credential['account'])}")
        fields = ("kind", "id", "created_at", "last_used_at", "expires_at", "revoke")
        lines.extend(f"    {name}: {literal(credential[name])}" for name in fields)
    if credentials:
        lines.append("Revoke a key pair: mb sa revoke <account> --kid <kid>")
        lines.append("Revoke an API key: mb sa api-key revoke <account> --id <id>")
    if data["truncated"]:
        lines.append("Connection list is truncated.")
    return "\n".join(lines)
