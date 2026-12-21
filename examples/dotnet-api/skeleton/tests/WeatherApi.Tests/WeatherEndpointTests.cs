using System.Net;
using System.Net.Http.Json;
using Microsoft.AspNetCore.Mvc.Testing;
using Xunit;

public class WeatherEndpointTests : IClassFixture<WebApplicationFactory<Program>>
{
    private readonly HttpClient client;

    public WeatherEndpointTests(WebApplicationFactory<Program> factory) =>
        client = factory.CreateClient();

    [Fact]
    public async Task WeatherForecastReturnsFiveForecasts()
    {
        var forecasts = await client.GetFromJsonAsync<WeatherForecast[]>("/weatherforecast");
        Assert.NotNull(forecasts);
        Assert.Equal(5, forecasts.Length);
    }

    [Fact]
    public async Task SwaggerDocumentDescribesWeatherEndpoint()
    {
        var document = await client.GetStringAsync("/swagger/v1/swagger.json");
        Assert.Contains("/weatherforecast", document);
    }

    [Fact]
    public async Task HealthEndpointSucceeds() =>
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/health")).StatusCode);
}
