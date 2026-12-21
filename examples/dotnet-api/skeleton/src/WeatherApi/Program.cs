var builder = WebApplication.CreateBuilder(args);
builder.Services.AddEndpointsApiExplorer();
builder.Services.AddSwaggerGen();
var app = builder.Build();

app.UseSwagger();
app.UseSwaggerUI();

app.MapGet("/health", () => Results.Ok());
app.MapGet("/weatherforecast", () =>
    Enumerable.Range(1, 5).Select(day =>
        new WeatherForecast(DateOnly.FromDateTime(DateTime.UtcNow.AddDays(day)),
            Random.Shared.Next(-20, 55))).ToArray());

app.Run();

public record WeatherForecast(DateOnly Date, int TemperatureC);
public partial class Program { }
