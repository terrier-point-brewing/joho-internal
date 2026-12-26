import TaxReportView from "./TaxReportView";

export default async function TaxReviewPage({ params }: { params: Promise<{ taskId: string }> }) {
  const { taskId } = await params;
  return <TaxReportView taskId={taskId} />;
}
