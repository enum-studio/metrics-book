import { Grants } from "../settings/grants";
import { getRouteApi, useLocation } from "@tanstack/react-router";
import { AdminSearch, Page } from "./ui";

export default function AdminConnections() {
  const route = getRouteApi("/shell/notree/administration/admin/connections");
  const { q } = route.useSearch();
  const value = useLocation({
    select: ({ search }) => (typeof search.q === "string" ? search.q : ""),
  });
  const navigate = route.useNavigate();
  return (
    <Page
      title="Workspace apps"
      note="AI assistants and command lines that people have connected. All times are UTC."
    >
      <AdminSearch
        label="Search connected apps"
        placeholder="Search by app or person"
        value={value}
        onChange={(value) => {
          void navigate({ search: { q: value || undefined }, replace: true });
        }}
      />
      <Grants own={false} search={q} />
    </Page>
  );
}
