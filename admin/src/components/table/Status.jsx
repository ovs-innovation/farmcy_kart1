import { Badge } from "@windmill/react-ui";

const Status = ({ status }) => {
  return (
    <>
      <span className="font-serif">
        {(status === "Pending" || status === "Inactive" || status === "Order Placed" || status === "Scheduled") && (
          <Badge type="warning">{status}</Badge>
        )}
        {status === "Waiting for Password Reset" && (
          <Badge type="warning">{status}</Badge>
        )}
        {(status === "Processing" || status === "Accepted" || status === "Order On The Way") && (
          <Badge>{status}</Badge>
        )}
        {(status === "Delivered" || status === "Active" || status === "Paid") && (
          <Badge type="success">{status}</Badge>
        )}
        {(status === "Cancel" || status === "Cancelled" || status === "Failed" || status === "Payment Failed") && (
          <Badge type="danger">{status}</Badge>
        )}
        {(status === "Refunded" || status === "Refund Requested") && (
          <Badge type="neutral">{status}</Badge>
        )}
        {status === `POS-Completed` && (
          <Badge className="dark:bg-teal-900 bg-teal-100">{status}</Badge>
        )}
      </span>
    </>
  );
};

export default Status;
