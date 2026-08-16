import {
  requestWithUi,
  type RequestUiOptions,
} from "./requestWithUi";

const DEFAULT_READ_UI_OPTIONS: RequestUiOptions = { showLoader: false };

export interface ProviderEntry {
  url: string;
  key: string;
}

export interface ProvidersResponse {
  providers?: Record<string, ProviderEntry>;
}

export const providerApi = {
  async getProviders(
    uiOptions: RequestUiOptions = DEFAULT_READ_UI_OPTIONS
  ): Promise<Record<string, ProviderEntry>> {
    const response = await requestWithUi<ProvidersResponse>(
      { url: "/admin_api/providers" },
      uiOptions
    );
    return response.providers || {};
  },

  async saveProviders(
    providers: Record<string, ProviderEntry>,
    uiOptions: RequestUiOptions = {}
  ): Promise<void> {
    await requestWithUi(
      {
        url: "/admin_api/providers",
        method: "POST",
        body: { providers },
      },
      uiOptions
    );
  },
};
