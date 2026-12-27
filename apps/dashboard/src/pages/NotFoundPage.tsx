import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { PageHeader } from "../components/PageHeader.js";

export function NotFoundPage(): ReactNode {
  return (
    <div>
      <PageHeader eyebrow="404" title="Page not found" description="That route does not exist in the dashboard." />
      <Link to="/" className="btn-primary">
        <span aria-hidden="true">←</span>
        Back to overview
      </Link>
    </div>
  );
}
