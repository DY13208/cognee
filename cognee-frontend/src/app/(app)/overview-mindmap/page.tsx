import { redirect } from "next/navigation";

// The mindmap is the Overview page now; this keeps old links and bookmarks working.
export default function Page() {
  redirect("/dashboard");
}
