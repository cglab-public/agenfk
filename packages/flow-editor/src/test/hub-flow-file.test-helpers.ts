export const FIXTURE_FLOW = {
  id: "flow-1",
  name: "Supervised flow",
  description: "Local hub-backed flow used to derive a draft clone.",
  steps: [
    { id: "s1", name: "TODO", order: 1, exitCriteria: "test passes" },
    {
      id: "s2",
      name: "DONE",
      order: 2,
      isAnchor: true,
      exitCriteria: "review complete",
    },
  ],
  version: "4",
  createdAt: new Date(),
  updatedAt: new Date(),
  source: "hub",
  hubFlowId: "remote-1",
  hubVersion: 1,
} as const;

export const FIXTURE_FLOW_2 = {
  ...FIXTURE_FLOW,
  id: "local-1",
  source: "local",
  hubFlowId: undefined,
  hubVersion: undefined,
} as const;

export function noisyFlowJson() {
  return {
    ...FIXTURE_FLOW,
    id: "flow-1",
    version: "4",
    createdAt: new Date(),
    updatedAt: new Date(),
    source: "local",
    hubFlowId: undefined,
    hubVersion: undefined,
    description: "extra noise",
  };
}
