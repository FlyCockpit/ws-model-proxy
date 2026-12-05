/** Plain guidance shared by the pure planner and transport refusals. */
export const NODE_NEEDS_UPDATE_MESSAGE =
  "This node needs an update. The server was updated, and this node runs an older wsmp. It can only be updated. Update it from the Nodes page or run `wsmp update` on the machine.";

export const UPDATE_ONLY_FORCE_MESSAGE =
  "This node only accepts updates. Stop the running instances on that machine, or run `wsmp update` there. Then try again without force.";
