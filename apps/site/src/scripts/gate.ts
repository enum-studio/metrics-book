// The Govern page's access check: picking who asks or what for runs the
// decision (src/lib/gate.ts) and adds a line to the audit log, newest first,
// three at most. Nothing moves by itself.
import { ASKERS, ASKS, FIRST, auditLine, decide, signsIn } from "../lib/gate";
import { setUpPressed } from "../lib/pressed";

for (const gate of document.querySelectorAll<HTMLElement>("[data-gate]")) {
  const find = (name: string) =>
    gate.querySelector<HTMLElement>(`[data-${name}]`) as HTMLElement;
  let who = FIRST.asker;
  let what = FIRST.ask;
  let next = 2;

  const show = () => {
    const asker = ASKERS[who];
    const ask = ASKS[what];
    const decision = decide(asker, ask);
    find("who").textContent = signsIn(asker);
    find("metric").innerHTML = ask.metric.replaceAll("_", "_<wbr>");
    const verdict = find("verdict");
    verdict.textContent = decision.allowed ? "allow" : "deny";
    verdict.classList.toggle("deny", !decision.allowed);
    find("rule").textContent = decision.rule;
    find("answer").textContent = decision.answer;
    const audit = find("audit");
    const line = gate.ownerDocument.createElement("li");
    line.textContent = auditLine(next++, asker, ask);
    audit.prepend(line);
    while (audit.children.length > 3) audit.lastElementChild?.remove();
  };

  setUpPressed(find("askers"), {
    onPress: (at) => {
      if (at === who) return;
      who = at;
      show();
    },
  });
  setUpPressed(find("asks"), {
    onPress: (at) => {
      if (at === what) return;
      what = at;
      show();
    },
  });
}
