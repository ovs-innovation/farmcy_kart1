let cashfreeLoadPromise = null;

/**
 * Dynamically load the Cashfree Web Checkout v3 JS SDK once in the browser.
 * Avoids adding a build-time dependency while supporting sandbox and production modes.
 */
export const loadCashfreeSdk = () => {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("Cashfree SDK can only load in the browser."));
  }

  if (typeof window.Cashfree === "function") {
    return Promise.resolve(window.Cashfree);
  }

  if (!cashfreeLoadPromise) {
    cashfreeLoadPromise = new Promise((resolve, reject) => {
      const existing = document.querySelector(
        'script[src="https://sdk.cashfree.com/js/v3/cashfree.js"]'
      );
      if (existing) {
        existing.addEventListener("load", () => {
          if (typeof window.Cashfree === "function") resolve(window.Cashfree);
          else reject(new Error("Cashfree SDK failed to initialize."));
        });
        existing.addEventListener("error", () => {
          cashfreeLoadPromise = null;
          reject(new Error("Failed to load Cashfree SDK script."));
        });
        return;
      }

      const script = document.createElement("script");
      script.src = "https://sdk.cashfree.com/js/v3/cashfree.js";
      script.async = true;
      script.onload = () => {
        if (typeof window.Cashfree === "function") {
          resolve(window.Cashfree);
        } else {
          cashfreeLoadPromise = null;
          reject(new Error("Cashfree SDK loaded but Cashfree global was missing."));
        }
      };
      script.onerror = () => {
        cashfreeLoadPromise = null;
        reject(new Error("Unable to load Cashfree checkout script. Check internet connection."));
      };
      document.head.appendChild(script);
    });
  }

  return cashfreeLoadPromise;
};

/**
 * Initialize a Cashfree SDK instance configured for sandbox or production.
 */
export const initCashfreeInstance = async (environment = "sandbox") => {
  const CashfreeFactory = await loadCashfreeSdk();
  const mode = environment === "production" ? "production" : "sandbox";
  return CashfreeFactory({ mode });
};
