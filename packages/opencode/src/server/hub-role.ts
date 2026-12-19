// True only in the process started as the hub (see cli/tui/hub.ts). Session "autoApprove"
// marks and the cross-origin write guard apply there and nowhere else.
export const HubRole = { server: false }
