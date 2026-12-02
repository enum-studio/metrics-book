import { useQuery } from "@tanstack/react-query";
import { meQuery } from "./theme";

export function DemoNotice({
  placement,
}: {
  placement: "rail" | "mobile" | "present" | "compact";
}) {
  const { data } = useQuery(meQuery);
  if (data?.kind !== "anonymous") return null;
  if (placement === "compact")
    return (
      <a
        className="demo-notice"
        href="https://metricsbook.io"
        title="Public demo with sample data. Built with Metrics Book."
      >
        Demo
      </a>
    );
  return (
    <p className={`demo-notice demo-notice-${placement}`}>
      <span>Public demo with sample data.</span>{" "}
      <span>
        Built with{" "}
        <a href="https://metricsbook.io" className="underline">
          Metrics Book
        </a>
        .
      </span>
    </p>
  );
}
