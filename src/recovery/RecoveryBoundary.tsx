import { Component, type ReactNode } from "react";
import { downloadRepairCopy } from "./backup";

export class RecoveryBoundary extends Component<{ children: ReactNode }, { failed: boolean; message: string }> {
  state = { failed: false, message: "" };

  static getDerivedStateFromError() { return { failed: true }; }

  render() {
    if (!this.state.failed) return this.props.children;
    return <main className="card m-4 p-4 space-y-3">
      <h1>Library could not be displayed</h1>
      <p>Save the original records for repair, or reload to try opening the library again.</p>
      <button className="soft-btn" onClick={async () => {
        try { await downloadRepairCopy(); this.setState({ message: "Download requested. Check your Downloads folder." }); }
        catch (error) { this.setState({ message: String(error) }); }
      }}>Download original records</button>
      <button className="soft-btn" onClick={() => location.reload()}>Reload</button>
      {this.state.message && <p role="status">{this.state.message}</p>}
    </main>;
  }
}
